"use client";

import { Suspense, useCallback, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ChevronDown, ChevronUp } from "lucide-react";
import Topbar from "@/components/layout/Topbar";
import Card from "@/components/ui/Card";
import Button from "@/components/ui/Button";
import StatusBadge from "@/components/ui/StatusBadge";
import Skeleton from "@/components/ui/Skeleton";
import ExportPanel from "@/components/log/ExportPanel";
import { AmmoniaRiskLog, SensorReading, Sensor, StatusLabel, SystemLog } from "@/lib/types";
import { PARAM_KEYS, PARAM_UI, ParamKey, statusOf, formatValue } from "@/lib/parameter";
import { PARAM_EMOJI } from "@/lib/param-icons";
import {
  AMONIA_UI,
  LOG_PARAM_AMONIA,
  LOG_PARAM_SISTEM,
  LogParam,
  SISTEM_UI,
  STATUS_TO_RISK,
  formatFraksi,
  resolveLogParam,
  riskToStatus,
} from "@/lib/ammonia";
import { dayRangeToIso, INTERVALS } from "@/lib/export";
import { api, ambilSensorSaya } from "@/lib/api";
import clsx from "clsx";
import { formatWaktu } from "@/lib/tanggal";
import HourSelect from "@/components/ui/HourSelect";
import TanggalInput from "@/components/ui/TanggalInput";
import KeAtas from "@/components/ui/KeAtas";

/** Keterangan singkat di bawah judul, per parameter. */
const DESKRIPSI: Record<LogParam, string> = {
  ph: "Pembacaan sensor pH air kolam",
  temperature_c: "Pembacaan sensor suhu air kolam",
  salinity_ppt: "Pembacaan sensor salinitas air kolam",
  [LOG_PARAM_AMONIA]: "Hasil hitung risiko amonia (NH₃) dari data sensor",
  [LOG_PARAM_SISTEM]: "Riwayat sensor tidak terbaca dan perangkat restart",
};

/** Kalimat satu baris log sistem, mis. "Sensor pH tidak terbaca". */
function teksLogSistem(log: SystemLog): string {
  const sensor = log.parameter ? PARAM_UI[log.parameter].short : "";
  if (log.kind === "sensor_error") return `Sensor ${sensor} tidak terbaca`;
  if (log.kind === "sensor_pulih") return `Sensor ${sensor} terbaca lagi`;
  return `Perangkat restart${log.detail ? ` (penyebab: ${log.detail})` : ""}`;
}

const STATUS_FILTERS: Array<StatusLabel | "Semua"> = [
  "Semua",
  "Aman",
  "Waspada",
  "Bahaya",
];

/** Nilai query param `status` di backend (huruf kecil, seperti enum StatusFilter). */
const STATUS_QUERY: Record<StatusLabel, "aman" | "waspada" | "bahaya"> = {
  Aman: "aman",
  Waspada: "waspada",
  Bahaya: "bahaya",
};

/** Satu permintaan = 25 baris, diiris di database (LIMIT/OFFSET). */
const PAGE = 25;

/** Jam bulat 00-23 untuk mode "jam": dua dropdown, bukan <input type="time">
 *  bebas menit. Label pakai titik ("23.00"), bukan titik dua ala ISO. */
const HOUR_OPTIONS: string[] = Array.from({ length: 24 }, (_, h) => String(h).padStart(2, "0"));
function jamLabel(h: string): string {
  return `${h}.00`;
}

/**
 * Dua cara melihat rentang waktu log:
 * - "hari": dua <input type="date">, granularitas satu hari penuh.
 * - "jam": satu tanggal + dua jam bulat, untuk menyempitkan ke jam tertentu
 *   dalam hari itu (misal 08.00 sampai 17.00).
 */
type RangeMode = "hari" | "jam";
const RANGE_MODES: Array<{ value: RangeMode; label: string }> = [
  { value: "hari", label: "Per hari" },
  { value: "jam", label: "Per jam" },
];

/** Param aktif dari `?param=` di URL (resolveLogParam, sama dengan Sidebar).
 *  Dipakai untuk state awal sekaligus untuk sinkron balik saat URL berubah
 *  dari luar (submenu sidebar, tombol Back). */
const resolveParam = resolveLogParam;

function FilterPill({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={clsx(
        // Tanpa nowrap di HP: grid 4 kolom rata cuma ~60px per pil di layar
        // 360px, jadi "Semua data"/"Salinitas" turun baris alih-alih meluber.
        "flex min-w-0 flex-wrap items-center justify-center leading-tight sm:whitespace-nowrap rounded-full border px-2 py-1.5 text-center text-[11px] font-semibold transition sm:px-3.5 sm:text-xs",
        active
          ? "border-brand-500 bg-brand-50 text-aksen-kuat"
          : "border-border text-muted hover:bg-bg"
      )}
    >
      {children}
    </button>
  );
}

export default function LogHistorisPage() {
  return (
    // Judul memuat parameter aktif (dari URL), jadi Topbar ada di dalam view.
    // Fallback tetap membawa Topbar supaya header tidak berkedip hilang.
    <Suspense
      fallback={
        <>
          <Topbar title="Log Historis" subtitle={DESKRIPSI.ph} />
          <LogRowsSkeleton />
        </>
      }
    >
      <LogHistorisView />
    </Suspense>
  );
}

function LogHistorisView() {
  const router = useRouter();

  // URL tetap sumber kebenaran untuk bookmark dan tombol Back, tapi parameter
  // yang dipakai render & fetch adalah state lokal, bukan useSearchParams()
  // langsung. Kalau menunggu navigasi Next selesai, ganti parameter terasa
  // lag. Klik men-set state dulu, URL disinkronkan belakangan lewat
  // handleParamChange().
  const rawParam = useSearchParams().get("param");
  const [param, setParam] = useState<LogParam>(() => resolveParam(rawParam));

  // Sinkron balik kalau URL berubah dari luar halaman ini (submenu sidebar,
  // tombol Back/Forward).
  useEffect(() => {
    setParam((prev) => {
      const next = resolveParam(rawParam);
      return prev === next ? prev : next;
    });
  }, [rawParam]);

  function handleParamChange(next: LogParam) {
    setParam(next);
    router.replace(`?param=${next}`, { scroll: false });
  }

  // Amonia bukan kolom sensor_readings, barisnya dari endpoint lain
  // (/quality/ammonia-risk/history), jadi halaman ini bercabang di sini.
  const isAmonia = param === LOG_PARAM_AMONIA;
  // Log sistem juga dari endpoint sendiri (/readings/system-logs). Status dan
  // interval tidak berlaku untuk kejadian, jadi filternya disembunyikan.
  const isSistem = param === LOG_PARAM_SISTEM;

  const [rows, setRows] = useState<SensorReading[]>([]);
  const [ammoniaRows, setAmmoniaRows] = useState<AmmoniaRiskLog[]>([]);
  const [sistemRows, setSistemRows] = useState<SystemLog[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [sensors, setSensors] = useState<Sensor[]>([]);
  // Supaya teks "belum ada device" tidak berkedip selama daftarnya dimuat.
  const [sensorsSiap, setSensorsSiap] = useState(false);
  // Device yang dilihat dan diunduh. "semua" = semua device di kolam milik user.
  const [deviceSel, setDeviceSel] = useState<number | "semua">("semua");
  const [statusFilter, setStatusFilter] = useState<StatusLabel | "Semua">("Semua");
  const [rangeMode, setRangeMode] = useState<RangeMode>("hari");
  // Kosong = semua waktu. Format "yyyy-mm-dd". Mode "hari" memakai keduanya,
  // mode "jam" cuma `dari` sebagai tanggal acuan.
  const [dari, setDari] = useState("");
  const [sampai, setSampai] = useState("");
  // Mode "jam": jam mulai/selesai di dalam tanggal `dari`, jam bulat saja
  // (HOUR_OPTIONS). Default "00" dan "00" berarti satu hari penuh, lewat
  // aturan wraparound di rentangIso().
  const [jamDari, setJamDari] = useState("00");
  const [jamSampai, setJamSampai] = useState("00");
  // Satu baris per device tiap N menit (diambil di backend). 0 = semua data.
  const [intervalMenit, setIntervalMenit] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Header rentang waktu dikuncupkan jadi satu baris judul; filternya tetap berlaku.
  const [ringkas, setRingkas] = useState(false);

  // Daftar sensor diambil sekali, untuk kartu Device dan panel unduh.
  useEffect(() => {
    ambilSensorSaya()
      .then(setSensors)
      .catch((err: unknown) =>
        setError(err instanceof Error ? err.message : "Gagal memuat daftar sensor.")
      )
      .finally(() => setSensorsSiap(true));
  }, []);

  const sensorTerpilih =
    deviceSel === "semua" ? sensors : sensors.filter((s) => s.deviceId === deviceSel);

  // Satu permintaan untuk seluruh halaman, bukan satu per sensor: parameter,
  // status, device, dan rentang waktu disaring di SQL sebelum LIMIT/OFFSET, jadi
  // 25 baris yang dikirim backend adalah 25 baris yang tampil.
  //
  // Tanpa device terpilih, device_id tidak dikirim: scope backend sudah
  // membatasi ke device milik user, dan urutan di sini kronologis, bukan
  // "terbaru per device" seperti dashboard.
  //
  // Satu fungsi untuk kedua mode. Keduanya menghasilkan start_time/end_time ISO
  // yang sama, jadi bagian pengambilan data tidak perlu tahu mode yang aktif.
  const rentangIso = useCallback((): { start?: string; end?: string } => {
    if (rangeMode === "hari") {
      // dayRangeToIso dipakai per sisi karena ia yang menangani tengah malam
      // lokal vs UTC. Sisi yang kosong tidak dikirim.
      return {
        start: dari ? dayRangeToIso(dari, dari).start : undefined,
        end: sampai ? dayRangeToIso(sampai, sampai).end : undefined,
      };
    }
    // Mode "jam" butuh `dari` sebagai hari acuan; tanpa tanggal, "08.00 sampai
    // 17.00" tidak berarti apa-apa.
    if (!dari) return {};
    // Jam yang dipilih adalah jam Jakarta, bukan jam browser.
    const start = new Date(`${dari}T${jamDari}:00:00+07:00`);
    let end = new Date(`${dari}T${jamSampai}:00:00+07:00`);
    // Wraparound: jam selesai <= jam mulai berarti jendelanya lewat tengah
    // malam ke hari berikutnya, bukan rentang kosong.
    if (end.getTime() <= start.getTime()) {
      end = new Date(end.getTime() + 24 * 60 * 60 * 1000);
    }
    return { start: start.toISOString(), end: end.toISOString() };
  }, [rangeMode, dari, sampai, jamDari, jamSampai]);

  const muatHalaman = useCallback(
    async (
      offset: number
    ): Promise<{
      sensor: SensorReading[];
      amonia: AmmoniaRiskLog[];
      sistem: SystemLog[];
      jumlah: number;
    }> => {
      const rentang = rentangIso();

      if (isSistem) {
        const halaman = await api.getSystemLogs({
          limit: PAGE,
          offset,
          ...(deviceSel !== "semua" ? { device_id: deviceSel } : {}),
          ...(rentang.start ? { start_time: rentang.start } : {}),
          ...(rentang.end ? { end_time: rentang.end } : {}),
        });
        return { sensor: [], amonia: [], sistem: halaman, jumlah: halaman.length };
      }
      const bersama = {
        limit: PAGE,
        offset,
        ...(deviceSel !== "semua" ? { device_id: deviceSel } : {}),
        ...(rentang.start ? { start_time: rentang.start } : {}),
        ...(rentang.end ? { end_time: rentang.end } : {}),
        ...(intervalMenit ? { interval_minutes: intervalMenit } : {}),
      };

      if (isAmonia) {
        const halaman = await api.getAmmoniaHistory({
          ...bersama,
          // Log amonia menampilkan kondisi terukur, bukan ramalan: horizon 0 saja.
          only_measured: true,
          ...(statusFilter !== "Semua"
            ? { risk_level: STATUS_TO_RISK[statusFilter] }
            : {}),
        });
        return { sensor: [], amonia: halaman, sistem: [], jumlah: halaman.length };
      }

      const halaman = await api.getReadings({
        ...bersama,
        param: param as ParamKey,
        ...(statusFilter !== "Semua" ? { status: STATUS_QUERY[statusFilter] } : {}),
      });
      return { sensor: halaman, amonia: [], sistem: [], jumlah: halaman.length };
    },
    [param, isAmonia, isSistem, statusFilter, rentangIso, deviceSel, intervalMenit]
  );

  // Ganti parameter/status/rentang, kembali ke halaman pertama.
  useEffect(() => {
    let batal = false;
    setLoading(true);
    setError(null);
    muatHalaman(0)
      .then((page) => {
        if (batal) return;
        setRows(page.sensor);
        setAmmoniaRows(page.amonia);
        setSistemRows(page.sistem);
        setHasMore(page.jumlah === PAGE);
      })
      .catch((err: unknown) => {
        if (batal) return;
        setError(err instanceof Error ? err.message : "Gagal memuat log sensor.");
      })
      .finally(() => {
        if (!batal) setLoading(false);
      });
    return () => {
      batal = true;
    };
  }, [muatHalaman]);

  async function handleMuatLagi() {
    setLoadingMore(true);
    setError(null);
    try {
      const page = await muatHalaman(
        isSistem ? sistemRows.length : isAmonia ? ammoniaRows.length : rows.length
      );
      setRows((sebelumnya) => [...sebelumnya, ...page.sensor]);
      setAmmoniaRows((sebelumnya) => [...sebelumnya, ...page.amonia]);
      setSistemRows((sebelumnya) => [...sebelumnya, ...page.sistem]);
      setHasMore(page.jumlah === PAGE);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Gagal memuat log sensor.");
    } finally {
      setLoadingMore(false);
    }
  }

  const meta = isSistem ? SISTEM_UI : isAmonia ? AMONIA_UI : PARAM_UI[param as ParamKey];
  const kosong = isSistem
    ? sistemRows.length === 0
    : isAmonia
      ? ammoniaRows.length === 0
      : rows.length === 0;

  return (
    <>
    <Topbar title={`Log Historis ${meta.short}`} subtitle={DESKRIPSI[param]} />
    <div className="flex-1 space-y-5 p-5 sm:p-8">
      {/* Satu pilihan device untuk seluruh halaman: daftar log di bawah dan
          panel unduh sama-sama mengikutinya. */}
      <Card className="p-4">
        {/* Judul kartu sekaligus label dropdown, supaya tidak ada label ganda. */}
        <label
          htmlFor="pilih-device"
          className="mb-3 block font-display text-base font-semibold text-ink"
        >
          Device
        </label>
        {sensors.length === 0 ? (
          sensorsSiap && (
            <p className="text-sm text-muted">Belum ada device yang terhubung ke kolam Anda.</p>
          )
        ) : (
          <>
            {/* Dropdown, sama gayanya dengan pilihan Parameter di panel unduh. */}
            <div className="sm:w-72">
              <select
                id="pilih-device"
                value={deviceSel}
                onChange={(e) =>
                  setDeviceSel(e.target.value === "semua" ? "semua" : Number(e.target.value))
                }
                className="input-field"
              >
                <option value="semua">Semua device</option>
                {sensors.map((s) => (
                  <option key={s.deviceId} value={s.deviceId}>
                    {s.kolamNama} ({s.deviceCode})
                  </option>
                ))}
              </select>
            </div>
            <p className="mt-2 text-xs text-muted">
              Pilih device yang datanya ingin Anda lihat. Daftar log dan berkas unduhan di bawah
              akan mengikuti pilihan ini.
            </p>
          </>
        )}
      </Card>

      <ExportPanel sensors={sensorTerpilih} />

      {error && (
        <p className="rounded-lg bg-status-bahayaBg px-3.5 py-2.5 text-sm text-status-bahaya">
          {error}
        </p>
      )}

      {/* Satu panel: area kontrol dan area data menyatu, dipisah garis tipis.
          Tanpa overflow-hidden, karena outline fokus kolom tanggal dan tombol
          pil di dalamnya akan terpotong. */}
      <Card className="p-0">
        {/* Header lengket: tetap di atas layar saat log digulir, jadi rentang
            dan status bisa diganti tanpa kembali ke atas. Latar putih menutup
            baris yang lewat di bawahnya; z-10 menjaga dropdown jam di atas baris.
            Garis bawahnya juga jadi pemisah dengan bagian berikutnya. */}
        <div className="sticky top-0 z-10 rounded-t-xl2 border-b border-border bg-surface">
          {/* Pemilih mode rentang (hari/jam), lihat RangeMode di atas. Grid 2
              kolom rata, bukan flex-wrap, supaya kedua pil sama lebar. Judul
              "Rentang Waktu" di atasnya sama dengan judul bagian di aplikasi mobile. */}
          <div className={clsx("p-4", !ringkas && "pb-0")}>
            {/* Kuncup: header tinggal baris judul ini, tetap menempel. Seluruh
                baris jadi tombol, bukan hanya panahnya. */}
            <button
              type="button"
              onClick={() => setRingkas((v) => !v)}
              aria-expanded={!ringkas}
              className={clsx("flex w-full items-center justify-between text-left", !ringkas && "mb-2")}
            >
              <span className="text-sm font-semibold text-ink">
                Rentang Waktu{" "}
                <span className="text-xs font-normal text-muted">
                  (lihat data per hari atau per jam)
                </span>
              </span>
              <span className="-my-1.5 -mr-1.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-bg">
                {ringkas ? (
                  <ChevronDown className="h-4 w-4" strokeWidth={2.2} />
                ) : (
                  <ChevronUp className="h-4 w-4" strokeWidth={2.2} />
                )}
              </span>
            </button>
            <div className={clsx("grid grid-cols-2 gap-2", ringkas && "hidden")}>
              {RANGE_MODES.map((m) => (
                <FilterPill
                  key={m.value}
                  active={rangeMode === m.value}
                  onClick={() => setRangeMode(m.value)}
                >
                  {m.label}
                </FilterPill>
              ))}
            </div>
            {/* Interval: satu data per device tiap 15/30/60 menit, supaya rentang
                panjang tidak tenggelam dalam ribuan baris. */}
            <div className={clsx("mt-3", (ringkas || isSistem) && "hidden")}>
              {/* Gaya sama dengan judul "Rentang Waktu" di atas. */}
              <p className="mb-2 text-sm font-semibold text-ink">
                Interval{" "}
                <span className="text-xs font-normal text-muted">
                  (jarak waktu antar data yang ditampilkan)
                </span>
              </p>
              <div className="grid grid-cols-4 gap-2">
                {INTERVALS.map((iv) => (
                  <FilterPill
                    key={iv.value}
                    active={intervalMenit === iv.value}
                    onClick={() => setIntervalMenit(iv.value)}
                  >
                    {iv.label}
                  </FilterPill>
                ))}
              </div>
            </div>
          </div>

          {/* Satu baris kontrol: rentang waktu di kiri, pil status di kanan.
              Di layar sempit keduanya menumpuk. */}
          <div
            className={clsx(
              "flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between",
              ringkas && "hidden"
            )}
          >
            {/* Rentang waktu: bentuk kolomnya berubah sesuai `rangeMode`, tapi
                semuanya bermuara ke start_time/end_time lewat rentangIso().
                Kosong berarti semua waktu. Label "Rentang" di sini dihapus karena
                sudah ada judul "Rentang Waktu" di atas pil mode. */}
            <div className="flex flex-wrap items-center gap-2">
              {/* Tanpa text-xs: ukuran huruf diserahkan ke .input-field, yang 16px di
                  mobile supaya Safari iOS tidak memperbesar viewport. */}
              {rangeMode === "hari" && (
                <>
                  <TanggalInput
                    value={dari}
                    max={sampai || undefined}
                    onChange={setDari}
                    className="w-auto py-1.5"
                    label="Tanggal mulai"
                  />
                  <span className="text-xs text-muted">s/d</span>
                  <TanggalInput
                    value={sampai}
                    min={dari || undefined}
                    onChange={setSampai}
                    className="w-auto py-1.5"
                    label="Tanggal akhir"
                  />
                </>
              )}
              {rangeMode === "jam" && (
                <>
                  <TanggalInput
                    value={dari}
                    onChange={setDari}
                    className="w-auto py-1.5"
                    label="Tanggal"
                  />
                  {/* Dua HourSelect, jam bulat saja (HOUR_OPTIONS). Jam selesai boleh
                      lebih kecil atau sama dengan jam mulai: itu berarti jendela
                      melewati tengah malam, bukan kombinasi tidak valid, dan
                      ditangani rentangIso(). */}
                  <HourSelect
                    value={jamDari}
                    onChange={setJamDari}
                    options={HOUR_OPTIONS}
                    format={jamLabel}
                    label="Jam mulai"
                  />
                  <span className="text-xs text-muted">s/d</span>
                  <HourSelect
                    value={jamSampai}
                    onChange={setJamSampai}
                    options={HOUR_OPTIONS}
                    format={jamLabel}
                    label="Jam akhir"
                  />
                </>
              )}
            </div>

            <div
              // Ganti utuh, bukan ditambah "hidden": sm:flex akan mengalahkannya.
              className={isSistem ? "hidden" : "grid grid-cols-4 gap-2 sm:flex sm:flex-wrap"}
            >
              {STATUS_FILTERS.map((s) => (
                <FilterPill
                  key={s}
                  active={statusFilter === s}
                  onClick={() => setStatusFilter(s)}
                >
                  {s}
                </FilterPill>
              ))}
            </div>
          </div>

          {/* Pemilih parameter khusus layar sempit, ikut lengket dan ikut
              menguncup bersama rentang waktu di atasnya. Di atas lg submenu
              sidebar (yang juga lengket) sudah mengerjakan hal yang sama; di
              bawah lg sidebar tidak dirender dan bar bawah tidak punya submenu,
              jadi tanpa ini parameter terkunci di pH. Lima pil: 3 kolom di HP
              (dua baris, label tidak terpotong), 5 kolom rata mulai sm. */}
          <div
            className={clsx(
              "grid grid-cols-3 gap-2 border-t border-border px-4 py-3 sm:grid-cols-5 lg:hidden",
              ringkas && "hidden"
            )}
          >
            {[
              ...PARAM_KEYS.map((p) => ({ value: p as LogParam, label: PARAM_UI[p].short })),
              { value: LOG_PARAM_AMONIA as LogParam, label: AMONIA_UI.short },
              { value: LOG_PARAM_SISTEM as LogParam, label: SISTEM_UI.short },
            ].map(({ value, label }) => (
              <FilterPill
                key={value}
                active={param === value}
                onClick={() => handleParamChange(value)}
              >
                <span aria-hidden className="mr-1">{PARAM_EMOJI[value]}</span>
                {label}
              </FilterPill>
            ))}
          </div>
        </div>

        {/* Daftar reading, satu parameter saja. Badge-nya memakai ambang yang
            sama dengan filter status di backend (app/core/water_thresholds.py),
            bukan fuzzy Mamdani: klasifikasi Mamdani ditulis jauh lebih jarang
            daripada reading, jadi status fuzzy per baris tidak ada datanya. */}
        {/* Saat parameter diganti, baris lama dibiarkan di tempatnya dan cuma
            diredupkan. Menumpuk kerangka 6 baris di atas daftar 25 baris bikin
            tingginya melompat naik lalu turun. Kerangka cuma dipakai kalau
            memang belum ada apa pun untuk ditampilkan. */}
        <div
          className={clsx(
            // Tanpa border-t: garis bawah header lengket sudah memisahkan.
            "antar:border-t antar:border-border transition-opacity duration-200 motion-reduce:transition-none",
            loading && "opacity-50"
          )}
        >
          {loading && kosong && <LogRowsSkeleton />}
          {!loading && kosong && (
            <p className="p-6 text-center text-sm text-muted">
              Tidak ada data {meta.short} untuk filter yang dipilih.
            </p>
          )}

          {/* Baris amonia: sumbernya tabel ammonia_risks, bukan sensor_readings.
              Badge-nya memakai risk_level yang tersimpan, bukan hitung ulang di
              browser, supaya log dan kartu tidak berselisih kalau ambang di
              backend diubah. */}
          {isAmonia &&
            ammoniaRows.map((r, i) => {
              const status = riskToStatus(r.risk_level);
              return (
                <div
                  key={`${r.device_code}-${r.target_time}-${r.horizon_minutes}-${i}`}
                  className="flex items-center justify-between gap-4 px-5 py-4"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-ink">
                      {r.device_code}{" "}
                      <span className="text-muted">
                        fraksi NH₃ toksik{" "}
                        {r.fraction_nh3_pct != null
                          ? `${formatFraksi(r.fraction_nh3_pct)}%`
                          : "N/A"}{" "}
                        dari TAN
                      </span>
                    </p>
                    {/* Cuma waktunya. Halaman ini hanya meminta baris terukur
                        (only_measured: true di muatHalaman), jadi tidak ada
                        keterangan horizon ramalan yang perlu ditampilkan. */}
                    {/* brand-700 + semibold: waktu adalah kunci baca baris log, dan
                        `muted` membuatnya terbaca paling akhir. Warna merek,
                        bukan warna status, supaya tidak tertukar dengan badge
                        di kolom sebelahnya. */}
                    <p className="text-xs font-semibold text-aksen-kuat">
                      {formatWaktu(r.target_time)}
                    </p>
                  </div>
                  <div className="shrink-0">
                    {r.fraction_nh3_pct == null ? (
                      <StatusBadge status="ERROR" size="sm" />
                    ) : (
                      status && <StatusBadge status={status} size="sm" />
                    )}
                  </div>
                </div>
              );
            })}

          {/* Baris log sistem: satu kejadian per baris. Error dan restart memakai
              badge ERROR biru, sensor yang terbaca lagi memakai Aman. */}
          {isSistem &&
            sistemRows.map((log) => (
              <div key={log.id} className="flex items-center justify-between gap-4 px-5 py-4">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-ink">
                    {log.device_code} <span className="text-muted">{teksLogSistem(log)}</span>
                  </p>
                  <p className="text-xs font-semibold text-aksen-kuat">{formatWaktu(log.time)}</p>
                </div>
                <div className="shrink-0">
                  <StatusBadge status={log.kind === "sensor_pulih" ? "Aman" : "ERROR"} size="sm" />
                </div>
              </div>
            ))}

          {!isAmonia &&
            !isSistem &&
            rows.map((r, i) => {
            // Sesaat setelah parameter diganti, baris lama masih terpasang.
            // Kolom yang null harus tetap aman: formatValue() menerima number.
            const value = r[param as ParamKey] ?? null;
            return (
              <div
                key={`${r.device_code}-${r.time}-${i}`}
                className="flex items-center justify-between gap-4 px-5 py-4"
              >
                <div className="min-w-0">
                  <p className="text-sm font-medium text-ink">
                    {r.device_code}{" "}
                    <span className="text-muted">
                      {meta.label} terukur {value != null ? formatValue(value) : "N/A"}
                      {/* PARAM_UI.ph.unit === "pH", jadi satuannya tidak
                          perlu diulang untuk parameter pH. */}
                      {param === "ph" || value == null ? "" : ` ${meta.unit}`}
                    </span>
                  </p>
                  <p className="text-xs font-semibold text-aksen-kuat">
                    {formatWaktu(r.time)}
                  </p>
                </div>
                {/* Dibungkus supaya bisa shrink-0: StatusBadge tidak menerima
                    className, dan tanpa ini badge-nya kegencet di layar 375px. */}
                <div className="shrink-0">
                  {/* Bacaan ada tapi nilainya kosong = sensor tidak terbaca (nilaiError). */}
                  <StatusBadge
                    status={value == null ? "ERROR" : statusOf(param as ParamKey, value)}
                    size="sm"
                  />
                </div>
              </div>
            );
          })}

          {/* Tetap terpasang selama memuat, cuma dimatikan: kalau ikut hilang
              saat parameter diganti, tinggi panel menyusut lalu tumbuh lagi. */}
          {hasMore && (
            <div className="p-4 text-center">
              <Button variant="ghost" onClick={handleMuatLagi} disabled={loadingMore || loading}>
                {loadingMore ? "Memuat..." : "Muat lebih banyak"}
              </Button>
            </div>
          )}
        </div>
      </Card>

      <KeAtas />
    </div>
    </>
  );
}

/** Tiruan baris log: device + waktu di kiri, badge status di kanan. Dipakai
 *  juga sebagai fallback Suspense, jadi sama sebelum dan sesudah hydrate. */
function LogRowsSkeleton() {
  return (
    <div className="antar:border-t antar:border-border">
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <div key={i} className="flex items-center justify-between gap-4 px-5 py-4">
          <div>
            <Skeleton className="h-4 w-52" />
            <Skeleton className="mt-2 h-3 w-36" />
          </div>
          <Skeleton className="h-6 w-16 shrink-0 rounded-full" />
        </div>
      ))}
    </div>
  );
}
