/**
 * =============================================================================
 *  Kalibrasi Terpadu pH dan EC (Salinitas) - KrabCare
 * =============================================================================
 *
 *  Deskripsi:
 *    Satu sketsa untuk mengkalibrasi sensor pH dan sensor EC. Keduanya memakai
 *    regresi linear dengan jumlah titik fleksibel (maks PH_MAX_TITIK dan
 *    EC_MAX_TITIK) dan nilai larutan standar bebas. Sketsa membaca tegangan
 *    sensor dengan cara yang sama seperti firmware utama (median filter 30
 *    sampel), menampilkan nilai langsung (live) setiap 2 detik, dan menghitung
 *    konstanta kalibrasi lewat perintah dari Serial Monitor.
 *
 *  Penggunaan:
 *    - Serial Monitor: 115200 baud, line ending "Newline".
 *    - Ketik "bantuan" untuk melihat daftar perintah.
 *    - Konstanta hasil perhitungan langsung dipakai pada tampilan live
 *      (hanya di RAM) agar bisa diverifikasi, lalu salin ke firmware utama
 *      dan upload ulang firmware utama.
 *
 *  Model kalibrasi:
 *    pH : pH = PH_SLOPE * V + PH_OFFSET                    (V dalam Volt)
 *    EC : y_i = EC_std_i * (1 + EC_ALPHA * (T_i - 25))     (EC pada suhu T_i)
 *         y   = EC_K * (x - EC_V0)                         (x = V_EC dalam mV)
 *    Satu titik EC atau opsi "echitung nol" memakai garis lewat titik nol.
 *
 *  Keluaran terstruktur (untuk disimpan ke berkas, lihat logger_kalibrasi.py):
 *    DATA,millis,v_ph_V,ph,v_ec_mV,suhu_C,ec25_mScm,sal_ppt   (bila 'csv on')
 *    TITIK_PH,no,ph_buffer,v_rata_V,sd_mV,suhu_C              (tiap rekam pH)
 *    TITIK_EC,no,ec_std_mScm,v_rata_mV,sd_mV,suhu_C           (tiap rekam EC)
 *    HASIL_PH,jumlah_titik,slope,offset,r2,model              (tiap phhitung)
 *    HASIL_EC,jumlah_titik,k,v0,r2,model                      (tiap echitung)
 *    Kolom kosong berarti tidak tersedia (mis. suhu tidak terbaca).
 *
 *  Perangkat keras (sama dengan firmware utama):
 *    - ESP32 DevKitC V4, DS18B20 (GPIO33), ADS1115 (SDA=21, SCL=22)
 *    - Sensor pH di ADS1115 kanal A0, sensor EC di ADS1115 kanal A1
 * =============================================================================
 */

#include <Wire.h>
#include <Adafruit_ADS1X15.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <math.h>

// ----------------------------- Konfigurasi pin -------------------------------
#define ONE_WIRE_BUS 33
#define I2C_SDA_PIN  21
#define I2C_SCL_PIN  22
#define ADS_CH_PH     0
#define ADS_CH_EC     1

// ------------------- Konstanta kalibrasi awal (nilai saat ini) ---------------
// Isi dengan nilai yang sedang terpasang di firmware utama.
const float PH_SLOPE_AWAL  = -5.84f;
const float PH_OFFSET_AWAL = 15.70f;
const float EC_K_AWAL      = 0.03351f;
const float EC_V0_AWAL     = 0.0f;

float PH_SLOPE  = PH_SLOPE_AWAL;    // dapat berubah lewat perintah (di RAM)
float PH_OFFSET = PH_OFFSET_AWAL;
float EC_K      = EC_K_AWAL;
float EC_V0     = EC_V0_AWAL;       // offset tegangan (mV), dihitung bila titik >= 2
const float EC_ALPHA = 0.02f;       // koefisien suhu per derajat C

const float EC_STD_DEFAULT = 12.88f;   // mS/cm (dipakai bila 'ec' tanpa angka)

// ------------------------- Titik kalibrasi (fleksibel) -----------------------
const int PH_MAX_TITIK = 8;
float phRef[PH_MAX_TITIK];             // nilai larutan buffer
float phV[PH_MAX_TITIK];               // tegangan hasil rekam (V)
float phSuhu[PH_MAX_TITIK];            // suhu larutan saat direkam (C)
int   phJumlah = 0;

const int EC_MAX_TITIK = 8;
float ecStd[EC_MAX_TITIK];             // nilai larutan pada 25 C (mS/cm)
float ecMv[EC_MAX_TITIK];              // tegangan hasil rekam (mV)
float ecSuhu[EC_MAX_TITIK];            // suhu larutan saat direkam (C)
int   ecJumlah = 0;

// ------------------------------ Parameter baca -------------------------------
const int SAMPLE_COUNT   = 30;         // sampel ADC per satu kali baca (median)
const int JUMLAH_RATA    = 8;          // jumlah bacaan median yang dirata-ratakan saat merekam
const unsigned long INTERVAL_LIVE_MS = 2000UL;

OneWire oneWire(ONE_WIRE_BUS);
DallasTemperature ds18b20(&oneWire);
Adafruit_ADS1115 ads;

int16_t adcBuffer[SAMPLE_COUNT];
bool streaming = true;
bool csvAktif  = false;                // bila true, tiap bacaan live juga dicetak sebagai baris DATA
unsigned long lastLiveMillis = 0;

// =============================================================================
// FUNGSI BACA SENSOR (sama dengan firmware utama)
// =============================================================================

/** Median dari array ADC mentah (insertion sort). */
int16_t getMedianValue(int16_t arr[], int len) {
  int16_t sorted[SAMPLE_COUNT];
  memcpy(sorted, arr, len * sizeof(int16_t));
  for (int i = 1; i < len; i++) {
    int16_t key = sorted[i];
    int j = i - 1;
    while (j >= 0 && sorted[j] > key) {
      sorted[j + 1] = sorted[j];
      j--;
    }
    sorted[j + 1] = key;
  }
  if (len % 2 == 0) return (sorted[len / 2] + sorted[len / 2 - 1]) / 2;
  return sorted[len / 2];
}

/** Tegangan (Volt) pada satu kanal ADS1115 dengan median filter. */
float bacaTeganganADS(uint8_t channel) {
  for (int i = 0; i < SAMPLE_COUNT; i++) {
    adcBuffer[i] = ads.readADC_SingleEnded(channel);
    delay(5);
  }
  return ads.computeVolts(getMedianValue(adcBuffer, SAMPLE_COUNT));
}

/**
 * Rata-rata dari n bacaan median (dipakai saat merekam titik kalibrasi).
 * sd (Volt) diisi simpangan baku antar bacaan sebagai ukuran kestabilan.
 */
float rataTeganganSD(uint8_t channel, int n, float &sd) {
  float sum = 0.0f, sumSq = 0.0f;
  for (int i = 0; i < n; i++) {
    float v = bacaTeganganADS(channel);
    sum   += v;
    sumSq += v * v;
  }
  float mean = sum / n;
  float var  = sumSq / n - mean * mean;
  sd = (var > 0.0f) ? sqrtf(var) : 0.0f;
  return mean;
}

/** Suhu air (C) dari DS18B20, atau NAN bila gagal setelah 3 percobaan. */
float bacaSuhu() {
  for (int i = 0; i < 3; i++) {
    ds18b20.requestTemperatures();
    float t = ds18b20.getTempCByIndex(0);
    if (t != DEVICE_DISCONNECTED_C && !isnan(t)) return t;
    delay(200);
  }
  return NAN;
}

/** Konversi EC pada suhu T (mS/cm) ke salinitas praktis (ppt), skala PSS-78. */
double salinityPSS78(double ecT, double T) {
  double R  = ecT / 42.914;
  double rt = (((1.0031e-9 * T - 6.9698e-7) * T + 1.104259e-4) * T + 2.00564e-2) * T + 0.6766097;
  double Rt = R / rt;
  if (Rt <= 0) return 0;
  double x = sqrt(Rt);
  double S  = 0.0080 + x * (-0.1692 + x * (25.3851 + x * (14.0941 + x * (-7.0261 + x * 2.7081))));
  double dS = (T - 15.0) / (1.0 + 0.0162 * (T - 15.0)) *
              (0.0005 + x * (-0.0056 + x * (-0.0066 + x * (-0.0375 + x * (0.0636 + x * -0.0144)))));
  return S + dS;
}

/** Mencetak angka untuk kolom CSV; kolom dikosongkan bila NAN. */
void cetakKolom(float v, int desimal) {
  if (!isnan(v)) Serial.print(v, desimal);
}

// =============================================================================
// TAMPILAN LIVE
// =============================================================================

/** Menampilkan bacaan langsung memakai konstanta kalibrasi yang sedang aktif. */
void tampilkanLive() {
  float t    = bacaSuhu();
  float vPh  = bacaTeganganADS(ADS_CH_PH);
  float vEc  = bacaTeganganADS(ADS_CH_EC);
  float mvEc = vEc * 1000.0f;

  float ph = PH_SLOPE * vPh + PH_OFFSET;   // tanpa clamp agar nilai aneh terlihat

  float tPakai = isnan(t) ? 25.0f : t;
  float ecT = EC_K * (mvEc - EC_V0);
  if (ecT < 0) ecT = 0;
  float ec25 = ecT / (1.0f + EC_ALPHA * (tPakai - 25.0f));
  float sal  = (ecT > 0.1f) ? (float)salinityPSS78(ecT, tPakai) : 0.0f;

  Serial.printf("V_pH=%.4f V | pH=%.2f | V_EC=%.1f mV | T=", vPh, ph, mvEc);
  if (isnan(t)) Serial.print("ERR(DS18B20)");
  else          Serial.printf("%.2f C", t);
  Serial.printf(" | EC25=%.3f mS/cm | Sal=%.2f ppt\n", ec25, sal);

  if (csvAktif) {
    Serial.printf("DATA,%lu,%.4f,%.3f,%.2f,", millis(), vPh, ph, mvEc);
    cetakKolom(t, 2);
    Serial.printf(",%.4f,%.3f\n", ec25, sal);
  }
}

// =============================================================================
// KALIBRASI pH (multi titik, regresi linear)
// =============================================================================

/** Merekam satu titik pH pada larutan buffer bernilai phRefNilai. */
void rekamPH(float phRefNilai) {
  if (phJumlah >= PH_MAX_TITIK) {
    Serial.printf("[ERROR] Titik pH penuh (maks %d). Gunakan 'phhapus' atau 'phulang'.\n", PH_MAX_TITIK);
    return;
  }
  Serial.printf("Merekam pH %.2f ... (jangan geser probe, +-4 detik)\n", phRefNilai);
  float sd;
  float v = rataTeganganSD(ADS_CH_PH, JUMLAH_RATA, sd);
  float t = bacaSuhu();

  phRef[phJumlah]  = phRefNilai;
  phV[phJumlah]    = v;
  phSuhu[phJumlah] = t;
  phJumlah++;

  Serial.printf("Tercatat titik %d: pH %.2f -> V = %.4f V (SD %.2f mV) | T = ",
                phJumlah, phRefNilai, v, sd * 1000.0f);
  if (isnan(t)) Serial.println("n/a (DS18B20 tidak terbaca)");
  else          Serial.printf("%.2f C\n", t);
  if (sd * 1000.0f > 2.0f) {
    Serial.println("[PERINGATAN] Bacaan belum stabil (SD > 2 mV). Tunggu lebih lama lalu rekam ulang ('phhapus').");
  }

  Serial.printf("TITIK_PH,%d,%.3f,%.4f,%.3f,", phJumlah, phRefNilai, v, sd * 1000.0f);
  cetakKolom(t, 2);
  Serial.println();
  Serial.println("Rekam titik lain dengan 'ph <nilai>' atau ketik 'phhitung'.");
}

void lihatPH() {
  if (phJumlah == 0) {
    Serial.println("Belum ada titik pH yang direkam.");
    return;
  }
  for (int i = 0; i < phJumlah; i++) {
    Serial.printf("Titik %d: pH %.2f | V = %.4f V | T = ", i + 1, phRef[i], phV[i]);
    if (isnan(phSuhu[i])) Serial.println("n/a");
    else                  Serial.printf("%.2f C\n", phSuhu[i]);
  }
}

/** Menghitung PH_SLOPE (m) dan PH_OFFSET (c) dengan kuadrat terkecil. */
void hitungPH() {
  int n = phJumlah;
  if (n < 2) {
    Serial.println("[ERROR] Minimal 2 titik pH harus direkam ('ph <nilai>').");
    return;
  }

  double sv = 0, sp = 0, svv = 0, svp = 0;
  double pMin = 1e9, pMax = -1e9;
  for (int i = 0; i < n; i++) {
    sv  += phV[i];
    sp  += phRef[i];
    svv += (double)phV[i] * phV[i];
    svp += (double)phV[i] * phRef[i];
    if (phRef[i] < pMin) pMin = phRef[i];
    if (phRef[i] > pMax) pMax = phRef[i];
  }
  if (pMax - pMin < 0.5) {
    Serial.println("[ERROR] Perlu minimal dua larutan dengan nilai pH berbeda (selisih >= 0.5).");
    return;
  }
  double den = n * svv - sv * sv;
  if (fabs(den) < 1e-9) {
    Serial.println("[ERROR] Tegangan antar titik hampir sama, cek probe dan larutan.");
    return;
  }
  double m = (n * svp - sv * sp) / den;
  double c = (sp - m * sv) / n;

  double pBar = sp / n, ssRes = 0, ssTot = 0, selisihMaks = 0;
  Serial.println("=== HASIL KALIBRASI pH ===");
  Serial.printf("Jumlah titik : %d\n", n);
  for (int i = 0; i < n; i++) {
    double phHitung = m * phV[i] + c;
    double selisih  = phHitung - phRef[i];
    Serial.printf("  Titik %d: pH %.2f -> hitung %.3f (selisih %+.3f)\n", i + 1, phRef[i], phHitung, selisih);
    ssRes += selisih * selisih;
    ssTot += (phRef[i] - pBar) * (phRef[i] - pBar);
    if (fabs(selisih) > selisihMaks) selisihMaks = fabs(selisih);
  }
  bool adaR2 = (n >= 3 && ssTot > 1e-12);
  double r2 = adaR2 ? 1.0 - ssRes / ssTot : 0.0;
  if (adaR2) Serial.printf("R^2 = %.5f\n", r2);
  if (n == 2) {
    Serial.println("[CATATAN] Dua titik: garis pasti melewati keduanya (selisih selalu 0), kualitas fit tidak bisa dinilai. Disarankan >= 3 titik.");
  }
  if (selisihMaks > 0.1) {
    Serial.println("[PERINGATAN] Ada titik dengan selisih > 0.1 pH. Ulangi titik itu atau cek kondisi elektroda.");
  }
  if (m >= 0) Serial.println("[PERINGATAN] Slope bernilai positif (biasanya negatif), cek urutan larutan/probe.");

  Serial.println("Salin ke firmware utama:");
  Serial.printf("float PH_SLOPE  = %.4f;\n", m);
  Serial.printf("float PH_OFFSET = %.4f;\n", c);
  PH_SLOPE  = (float)m;      // dipakai pada tampilan live untuk verifikasi
  PH_OFFSET = (float)c;
  Serial.println("(Konstanta baru sudah aktif di tampilan live. Verifikasi dengan salah satu buffer.)");

  Serial.printf("HASIL_PH,%d,%.5f,%.5f,", n, m, c);
  if (adaR2) Serial.printf("%.6f", r2);
  Serial.println(",regresi");
}

// =============================================================================
// KALIBRASI EC (multi titik, regresi linear)
// =============================================================================

/** Merekam satu titik EC pada larutan standar ecStdNilai (mS/cm pada 25 C). */
void rekamEC(float ecStdNilai) {
  if (ecJumlah >= EC_MAX_TITIK) {
    Serial.printf("[ERROR] Titik EC penuh (maks %d). Gunakan 'echapus' atau 'eculang'.\n", EC_MAX_TITIK);
    return;
  }
  Serial.printf("Merekam EC pada larutan %.3f mS/cm ... (jangan geser probe, +-4 detik)\n", ecStdNilai);
  float sd;
  float mv = rataTeganganSD(ADS_CH_EC, JUMLAH_RATA, sd) * 1000.0f;
  float sdMv = sd * 1000.0f;
  float t  = bacaSuhu();
  if (isnan(t)) {
    Serial.println("[PERINGATAN] DS18B20 tidak terbaca, suhu dianggap 25 C.");
    t = 25.0f;
  }
  if (mv < 5.0f) {
    Serial.println("[ERROR] Tegangan EC terlalu kecil, cek probe terendam/kabel/kanal A1. Titik tidak disimpan.");
    return;
  }
  ecStd[ecJumlah]  = ecStdNilai;
  ecMv[ecJumlah]   = mv;
  ecSuhu[ecJumlah] = t;
  ecJumlah++;
  Serial.printf("Tercatat titik %d: EC_std = %.3f mS/cm | V_EC = %.1f mV (SD %.2f mV) | T = %.2f C\n",
                ecJumlah, ecStdNilai, mv, sdMv, t);
  if (sdMv > 0.01f * mv) {
    Serial.println("[PERINGATAN] Bacaan belum stabil (SD > 1% dari V). Tunggu lebih lama lalu rekam ulang ('echapus').");
  }
  Serial.printf("TITIK_EC,%d,%.4f,%.2f,%.3f,%.2f\n", ecJumlah, ecStdNilai, mv, sdMv, t);
  Serial.println("Rekam titik lain dengan 'ec <nilai>' atau ketik 'echitung'.");
}

void lihatEC() {
  if (ecJumlah == 0) {
    Serial.println("Belum ada titik EC yang direkam.");
    return;
  }
  for (int i = 0; i < ecJumlah; i++) {
    Serial.printf("Titik %d: EC_std = %.3f mS/cm | V_EC = %.1f mV | T = %.2f C\n",
                  i + 1, ecStd[i], ecMv[i], ecSuhu[i]);
  }
}

/**
 * Menghitung EC_K dan EC_V0 dari semua titik yang tercatat.
 * lewatNol = true  : garis lewat titik nol (EC_V0 = 0), EC_K = sum(xy)/sum(xx)
 * lewatNol = false : regresi dengan offset bila titik >= 2 (satu titik otomatis lewat nol)
 */
void hitungEC(bool lewatNol) {
  int n = ecJumlah;
  if (n < 1) {
    Serial.println("[ERROR] Belum ada titik EC. Rekam dulu dengan 'ec <nilai>'.");
    return;
  }

  double sx = 0, sy = 0, sxx = 0, sxy = 0;
  double sMin = 1e9, sMax = -1e9;
  for (int i = 0; i < n; i++) {
    double x = ecMv[i];
    double y = (double)ecStd[i] * (1.0 + EC_ALPHA * (ecSuhu[i] - 25.0));
    sx += x;  sy += y;  sxx += x * x;  sxy += x * y;
    if (ecStd[i] < sMin) sMin = ecStd[i];
    if (ecStd[i] > sMax) sMax = ecStd[i];
  }

  bool nol = lewatNol || (n == 1);
  double m, b;
  if (nol) {
    if (sxx < 1e-9) {
      Serial.println("[ERROR] Tegangan EC terlalu kecil untuk dihitung.");
      return;
    }
    m = sxy / sxx;
    b = 0.0;
  } else {
    if ((sMax - sMin) < 0.05 * sMax) {
      Serial.println("[ERROR] Regresi dengan offset butuh minimal dua larutan dengan nilai berbeda.");
      Serial.println("        Bila semua titik larutan yang sama, pakai 'echitung nol'.");
      return;
    }
    double den = n * sxx - sx * sx;
    if (fabs(den) < 1e-9) {
      Serial.println("[ERROR] Tegangan antar titik hampir sama, cek probe dan larutan.");
      return;
    }
    m = (n * sxy - sx * sy) / den;
    b = (sy - m * sx) / n;
  }
  if (m <= 0) {
    Serial.println("[ERROR] Slope EC tidak positif, cek probe, larutan, dan urutan titik. Konstanta tidak diubah.");
    return;
  }
  double v0 = -b / m;

  // Selisih tiap titik (dikembalikan ke EC pada 25 C) dan R^2
  double ybar = sy / n, ssRes = 0, ssTot = 0;
  Serial.println("=== HASIL KALIBRASI EC ===");
  Serial.printf("Jumlah titik : %d | Model : %s\n", n,
                nol ? "lewat titik nol (EC_V0 = 0)" : "regresi dengan offset");
  for (int i = 0; i < n; i++) {
    double faktor = 1.0 + EC_ALPHA * (ecSuhu[i] - 25.0);
    double yAktual = (double)ecStd[i] * faktor;
    double yHitung = m * ecMv[i] + b;
    double ec25Hitung = yHitung / faktor;
    double selisih = ec25Hitung - ecStd[i];
    Serial.printf("  Titik %d: EC_std %.3f -> hitung %.3f mS/cm (selisih %+.3f = %+.2f %%)\n",
                  i + 1, ecStd[i], ec25Hitung, selisih, 100.0 * selisih / ecStd[i]);
    ssRes += (yAktual - yHitung) * (yAktual - yHitung);
    ssTot += (yAktual - ybar) * (yAktual - ybar);
  }
  bool adaR2 = (!nol && n >= 3 && ssTot > 1e-12);
  double r2 = adaR2 ? 1.0 - ssRes / ssTot : 0.0;
  if (adaR2) Serial.printf("R^2 = %.5f\n", r2);
  if (!nol && n == 2) {
    Serial.println("[CATATAN] Dua titik: garis pasti melewati keduanya (selisih selalu 0), kualitas fit tidak bisa dinilai. Disarankan >= 3 titik.");
  }
  if (!nol && fabs(v0) > 100.0) {
    Serial.println("[PERINGATAN] EC_V0 besar (>100 mV). Cek titik yang menyimpang, atau coba 'echitung nol'.");
  }

  Serial.println("Salin ke firmware utama:");
  Serial.printf("const float EC_K  = %.5ff;\n", m);
  Serial.printf("const float EC_V0 = %.2ff;\n", v0);
  EC_K  = (float)m;          // dipakai pada tampilan live untuk verifikasi
  EC_V0 = (float)v0;
  Serial.println("(EC_K dan EC_V0 baru sudah aktif di tampilan live. EC25 seharusnya mendekati nilai larutan.)");

  Serial.printf("HASIL_EC,%d,%.6f,%.3f,", n, m, v0);
  if (adaR2) Serial.printf("%.6f", r2);
  Serial.println(nol ? ",nol" : ",regresi");
}

// =============================================================================
// PERINTAH SERIAL
// =============================================================================

void tampilkanBantuan() {
  Serial.println();
  Serial.println("=== PERINTAH ===");
  Serial.printf ("ph <nilai>   : rekam satu titik pH, mis. 'ph 4.01' (maks %d titik)\n", PH_MAX_TITIK);
  Serial.println("ph4 ph6 ph9  : pintasan untuk 'ph 4.01', 'ph 6.86', 'ph 9.18'");
  Serial.println("phlihat      : tampilkan titik pH yang sudah direkam");
  Serial.println("phhitung     : hitung PH_SLOPE dan PH_OFFSET (regresi, minimal 2 titik)");
  Serial.println("phhapus      : hapus titik pH yang terakhir direkam");
  Serial.println("phulang      : hapus semua titik pH");
  Serial.printf ("ec <nilai>   : rekam satu titik EC, mis. 'ec 1.413' (maks %d titik)\n", EC_MAX_TITIK);
  Serial.println("ec           : rekam satu titik EC dengan larutan 12.88 mS/cm");
  Serial.println("eclihat      : tampilkan titik EC yang sudah direkam");
  Serial.println("echitung     : hitung EC_K dan EC_V0 (regresi; 1 titik = lewat nol)");
  Serial.println("echitung nol : hitung EC_K saja, garis dipaksa lewat titik nol");
  Serial.println("echapus      : hapus titik EC yang terakhir direkam");
  Serial.println("eculang      : hapus semua titik EC");
  Serial.println("csv on / off : cetak tiap bacaan live juga sebagai baris DATA (untuk logger)");
  Serial.println("stop         : hentikan tampilan live");
  Serial.println("mulai        : lanjutkan tampilan live");
  Serial.println("reset        : kembalikan konstanta ke nilai awal");
  Serial.println("bantuan      : tampilkan daftar ini");
  Serial.println();
}

/** Memproses perintah 'ph <nilai>'. */
void perintahPH(String arg) {
  arg.trim();
  float nilai = arg.toFloat();
  if (arg.length() == 0 || nilai <= 0.0f || nilai >= 14.0f) {
    Serial.println("[ERROR] Format: ph <nilai buffer>, mis. 'ph 7.00' (nilai antara 0 dan 14).");
    return;
  }
  rekamPH(nilai);
}

void prosesPerintah(String cmd) {
  cmd.trim();
  cmd.toLowerCase();
  if (cmd.length() == 0) return;

  if      (cmd == "ph4")      rekamPH(4.01f);
  else if (cmd == "ph6")      rekamPH(6.86f);
  else if (cmd == "ph9")      rekamPH(9.18f);
  else if (cmd == "phlihat")  lihatPH();
  else if (cmd == "phhitung") hitungPH();
  else if (cmd == "phulang") {
    phJumlah = 0;
    Serial.println("Semua titik pH dihapus.");
  }
  else if (cmd == "phhapus") {
    if (phJumlah > 0) {
      phJumlah--;
      Serial.printf("Titik pH ke-%d dihapus. Sisa %d titik.\n", phJumlah + 1, phJumlah);
    } else {
      Serial.println("Tidak ada titik pH untuk dihapus.");
    }
  }
  else if (cmd == "ph" || cmd.startsWith("ph ")) perintahPH(cmd.substring(2));
  else if (cmd == "eclihat")      lihatEC();
  else if (cmd == "echitung")     hitungEC(false);
  else if (cmd == "echitung nol") hitungEC(true);
  else if (cmd == "eculang") {
    ecJumlah = 0;
    Serial.println("Semua titik EC dihapus.");
  }
  else if (cmd == "echapus") {
    if (ecJumlah > 0) {
      ecJumlah--;
      Serial.printf("Titik EC ke-%d dihapus. Sisa %d titik.\n", ecJumlah + 1, ecJumlah);
    } else {
      Serial.println("Tidak ada titik EC untuk dihapus.");
    }
  }
  else if (cmd == "ec" || cmd.startsWith("ec ")) {
    String arg = cmd.substring(2);
    arg.trim();
    float nilai = (arg.length() > 0) ? arg.toFloat() : EC_STD_DEFAULT;
    if (nilai <= 0) Serial.println("[ERROR] Nilai larutan standar tidak valid.");
    else            rekamEC(nilai);
  }
  else if (cmd == "csv on") {
    csvAktif = true;
    Serial.println("Keluaran CSV aktif. Format baris DATA:");
    Serial.println("#DATA,millis,v_ph_V,ph,v_ec_mV,suhu_C,ec25_mScm,sal_ppt");
  }
  else if (cmd == "csv off") {
    csvAktif = false;
    Serial.println("Keluaran CSV dimatikan.");
  }
  else if (cmd == "stop")   { streaming = false; Serial.println("Live dihentikan."); }
  else if (cmd == "mulai")  { streaming = true;  Serial.println("Live dilanjutkan."); }
  else if (cmd == "reset") {
    PH_SLOPE = PH_SLOPE_AWAL;
    PH_OFFSET = PH_OFFSET_AWAL;
    EC_K = EC_K_AWAL;
    EC_V0 = EC_V0_AWAL;
    Serial.println("Konstanta dikembalikan ke nilai awal.");
  }
  else if (cmd == "bantuan") tampilkanBantuan();
  else Serial.println("Perintah tidak dikenal. Ketik 'bantuan'.");
}

// =============================================================================
// SETUP DAN LOOP
// =============================================================================

void setup() {
  Serial.begin(115200);
  Serial.setTimeout(100);
  delay(500);

  Wire.begin(I2C_SDA_PIN, I2C_SCL_PIN);
  ads.setGain(GAIN_ONE);                 // +-4.096 V
  if (!ads.begin()) {
    Serial.println("[ERROR] ADS1115 tidak terdeteksi! Cek SDA/SCL/alamat I2C.");
    while (true) delay(1000);
  }
  ds18b20.begin();

  Serial.println("\n=== KALIBRASI TERPADU pH + EC (KrabCare) ===");
  Serial.printf("Konstanta aktif: PH_SLOPE=%.4f, PH_OFFSET=%.4f, EC_K=%.5f, EC_V0=%.2f\n",
                PH_SLOPE, PH_OFFSET, EC_K, EC_V0);
  tampilkanBantuan();
  lastLiveMillis = millis();
}

void loop() {
  if (Serial.available()) {
    prosesPerintah(Serial.readStringUntil('\n'));
  }
  if (streaming && millis() - lastLiveMillis >= INTERVAL_LIVE_MS) {
    lastLiveMillis = millis();
    tampilkanLive();
  }
}
