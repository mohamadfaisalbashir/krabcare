"use client";

import Link from "next/link";
import { AlertTriangle, ArrowUpRight } from "lucide-react";
import clsx from "clsx";
import { AmmoniaRisk, StatusLabel } from "@/lib/types";
import type { ParamKey } from "@/lib/parameter";
import {
  AMBANG,
  AMONIA_UI,
  LOG_PARAM_AMONIA,
  formatFraksi,
  riskToStatus,
  skalaPersen,
  trenAmonia,
} from "@/lib/ammonia";

/** Sama dengan MARKER/ACCENT di ParameterStrip & PredictionPanel: titik dan
 *  garis membawa warna, kata yang membawa makna. */
const WARNA: Record<StatusLabel, string> = {
  Aman: "bg-status-aman",
  Waspada: "bg-status-waspada",
  Bahaya: "bg-status-bahaya",
};

const NAMA_PARAM: Record<ParamKey, string> = {
  ph: "pH",
  temperature_c: "suhu",
  salinity_ppt: "salinitas",
};

/** ["ph", "temperature_c"] -> "pH dan suhu"; tiga nama -> "pH, suhu, dan salinitas". */
function daftarParam(params: ParamKey[]): string {
  const nama = params.map((p) => NAMA_PARAM[p]);
  if (nama.length <= 2) return nama.join(" dan ");
  return `${nama.slice(0, -1).join(", ")}, dan ${nama.at(-1)}`;
}

/**
 * Kolom keempat di baris "Parameter" dan baris "Prediksi".
 *
 * Satu komponen dua mode supaya istilah dan ambangnya tidak bisa berbeda antar
 * baris. Bentuknya mengikuti tetangganya: nama di kiri, status di pojok kanan,
 * lalu isinya.
 */
export default function AmmoniaCell({
  mode,
  current,
  forecast,
  paramError = [],
}: {
  mode: "terkini" | "prediksi";
  current?: AmmoniaRisk | null;
  forecast?: AmmoniaRisk[];
  /** Sensor asal (pH/suhu/salinitas) yang error. Tidak kosong = nilai amonia
   *  yang tersisa adalah nilai lama: tampil "---", status ERROR, dan alasannya. */
  paramError?: ParamKey[];
}) {
  const error = paramError.length > 0;
  const isi =
    mode === "terkini"
      ? renderTerkini(current ?? null, paramError)
      : renderPrediksi(forecast ?? []);

  return (
    <div className="group px-1 py-4 sm:px-5 sm:py-3">
      <div className="flex items-center gap-2">
        <p className="truncate text-[16.67px] font-medium text-ink">{AMONIA_UI.label}</p>
        {/* Badge status pojok kanan cuma untuk baris "Parameter". Baris
            "Prediksi" memakai bulatan per horizon di dalam body, sama seperti
            ketiga kolom tetangganya di PredictionPanel. */}
        {mode === "terkini" && (
          <span className="ml-auto flex w-28 shrink-0 items-center gap-1.5 text-sm">
            {isi.status ? (
              <>
                <span aria-hidden className={clsx("h-2 w-2 rounded-full", WARNA[isi.status])} />
                <span className="font-semibold text-ink">{isi.status}</span>
              </>
            ) : error ? (
              // Amonia dihitung dari pH, suhu, salinitas: satu sensor error,
              // amonianya ikut ERROR. Biru sama dengan ParameterStrip.
              <>
                <span aria-hidden className="h-2 w-2 rounded-full bg-status-error" />
                <span className="font-semibold text-status-error">ERROR</span>
              </>
            ) : (
              <span className="text-muted">Belum ada data</span>
            )}
          </span>
        )}
        {mode === "terkini" && (
          <Link
            href={`/log-historis?param=${LOG_PARAM_AMONIA}`}
            aria-label={`Log historis ${AMONIA_UI.short}`}
            className="-mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-muted opacity-0 transition hover:bg-kaca/60 hover:text-aksen-kuat focus-visible:opacity-100 group-hover:opacity-100"
          >
            <ArrowUpRight className="h-4 w-4" strokeWidth={2.2} />
          </Link>
        )}
      </div>
      {isi.body}
    </div>
  );
}

function renderTerkini(
  risk: AmmoniaRisk | null,
  paramError: ParamKey[]
): {
  status: StatusLabel | null;
  body: React.ReactNode;
} {
  const error = paramError.length > 0;
  const status = error ? null : riskToStatus(risk?.risk_level);
  const nilai = error ? null : (risk?.fraction_nh3_pct ?? null);

  // Pita "optimal" = wilayah di bawah ambang perhatian. Satu skala dengan
  // penanda nilai (skalaPersen), aturan yang sama dengan optimalBand() dan
  // rangePercent() di parameter.ts.
  const lebarAman = skalaPersen(AMBANG.perhatian);
  const mulaiBahaya = skalaPersen(AMBANG.berbahaya);

  return {
    status,
    body: (
      <>
        {/* "%" polos, bukan AMONIA_UI.unit ("% dari TAN"). Unit penuh itu jauh
            lebih lebar daripada "pH", "°C", dan "ppt" di kolom tetangganya, dan
            karena baris ini rata kanan di mobile, angkanya jadi terdorong ke
            kiri dan tidak sejajar dengan kolom lain. Makna "dari TAN" tetap ada
            di AMONIA_DISCLAIMER dan di label pita di bawah. */}
        <p className="mt-3 flex items-baseline justify-end gap-1.5 sm:justify-start">
          <span
            className={clsx(
              "font-mono text-3xl font-semibold leading-none",
              error ? "text-muted" : "text-ink"
            )}
          >
            {error ? "---" : nilai != null ? formatFraksi(nilai) : "N/A"}
          </span>
          {!error && <span className="text-sm text-muted">%</span>}
        </p>

        {/* Amonia tidak punya sensor sendiri: ERROR-nya karena nilai asal
            yang kosong. Disebut hanya parameter yang error, gayanya sama
            dengan baris "Sensor error" di ParameterStrip. */}
        {error && (
          <p className="mt-2 flex flex-wrap items-center gap-x-1.5 text-xs">
            <span className="inline-flex items-center gap-1 font-semibold text-status-error">
              <AlertTriangle className="h-3.5 w-3.5" strokeWidth={2.2} />
              Error
            </span>
            <span className="text-muted">karena nilai {daftarParam(paramError)} tidak ada</span>
          </p>
        )}

        <div className="mt-4">
          <div className="relative h-1.5 rounded-full bg-status-waspadaBg/80">
            <span
              aria-hidden
              className="absolute inset-y-0 left-0 rounded-full bg-brand-700/25 dark:bg-aksen/30"
              style={{ width: `${lebarAman}%` }}
            />
            <span
              aria-hidden
              className="absolute inset-y-0 right-0 rounded-full bg-status-bahaya/20"
              style={{ left: `${mulaiBahaya}%` }}
            />
            {nilai != null && status && (
              <span
                className={clsx(
                  "absolute top-1/2 h-3 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-surface transition-[left] duration-500 ease-smooth motion-reduce:transition-none",
                  WARNA[status]
                )}
                style={{ left: `${skalaPersen(nilai)}%` }}
                title={`${formatFraksi(nilai)}% dari TAN`}
              />
            )}
          </div>
          <div className="mt-1 grid grid-cols-3 font-mono text-[10px] text-muted">
            <span className="text-left">0</span>
            <span className="text-center text-status-aman">
              0 s/d {formatFraksi(AMBANG.perhatian)}%
            </span>
            <span className="text-right text-status-bahaya">
              Bahaya ≥{formatFraksi(AMBANG.berbahaya)}%
            </span>
          </div>
        </div>
      </>
    ),
  };
}

/** Tiga horizon yang sama dengan HORIZONS di PredictionPanel, supaya kolom
 *  amonia memakai rentang waktu yang sama dengan tetangganya. */
const HORIZONS: readonly number[] = [15, 30, 60];

function renderPrediksi(forecast: AmmoniaRisk[]): {
  status: StatusLabel | null;
  body: React.ReactNode;
} {
  return {
    // Mode prediksi tidak punya status ringkasan (lihat PredictionPanel) dan
    // badge kepala kolomnya disembunyikan. Field ini cuma menjaga tipe
    // kembaliannya tetap sama dengan renderTerkini.
    status: null,
    body: (
      <>
        {/* Garis aksen netral, sama seperti PredictionPanel. Warna statusnya ada
            di bulatan per horizon di bawah. */}
        <div aria-hidden className="mt-3 h-0.5 rounded-full bg-ink" />

        <div className="mt-3 space-y-1.5">
          {HORIZONS.map((horizon) => {
            const row = forecast.find(
              (f) => f.horizon_minutes === horizon && f.fraction_nh3_pct != null
            );
            const nilai = row?.fraction_nh3_pct;
            const status = row ? riskToStatus(row.risk_level) : null;
            return (
              <p
                key={horizon}
                className="flex items-start gap-1.5 text-sm leading-relaxed text-ink"
              >
                <span
                  aria-hidden
                  className={clsx(
                    "mt-1.5 h-2 w-2 shrink-0 rounded-full",
                    status ? WARNA[status] : "bg-ink/15"
                  )}
                />
                <span>
                  <span className="font-medium">{horizon} menit:</span>{" "}
                  {typeof nilai === "number"
                    ? trenAmonia([nilai])
                    : "Belum ada data prediksi."}
                </span>
              </p>
            );
          })}
        </div>
      </>
    ),
  };
}
