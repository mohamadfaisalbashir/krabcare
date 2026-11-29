import Image from "next/image";

/**
 * `markOnly` dipakai sidebar saat terkuncup jadi rail ikon.
 *
 * Wordmark dihilangkan lewat conditional render, bukan dibungkus elemen baru:
 * login/page.tsx:46 mewarnainya lewat selektor `[&_span]:text-white
 * [&_span_span]:text-brass-300` yang bergantung pada tepat satu span luar dan
 * satu span bersarang. Pembungkus tambahan merusak logo di layar login tanpa
 * error apa pun.
 */
export default function Logo({
  className,
  markOnly = false,
}: {
  className?: string;
  markOnly?: boolean;
}) {
  return (
    <div className={`flex items-center gap-2.5 ${className ?? ""}`}>
      {/* unoptimized: berkasnya sudah WebP 384px, cukup untuk logo 96px
          di panel login pada layar 4x. */}
      <Image
        src="/logo.webp"
        alt=""
        width={36}
        height={36}
        unoptimized
        loading="eager"
      />
      {!markOnly && (
        <span className="font-display text-lg font-semibold tracking-tight text-ink">
          {/* brand-600, bukan 500: ini teks di atas latar terang. */}
          Krab<span className="text-aksen">Care</span>
        </span>
      )}
    </div>
  );
}
