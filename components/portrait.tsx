import type { Profile } from "@/lib/content"

/** The portrait of content/profile.yaml (`photo`); nothing without one. */
export function Portrait({ photo, className }: { photo: Profile["photo"]; className?: string }) {
  if (!photo?.file) return null
  return (
    // A plain <img>: one small file, the same in the server and the static build.
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={`${process.env.BASE_PATH ?? ""}${photo.file}`}
      width={photo.width}
      height={photo.height}
      alt={photo.alt}
      className={`object-cover object-[50%_20%] ${className ?? ""}`}
    />
  )
}
