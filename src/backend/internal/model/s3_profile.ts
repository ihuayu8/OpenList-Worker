import {
  getActualPath,
  isWithinUserRoot,
  type UserPermissionObj,
} from "../../pkg/permission"

export interface S3BucketMapping {
  name: string
  path: string
}

export interface S3Profile {
  enabled: boolean
  accessKeyId: string
  secretAccessKey: string
  buckets: S3BucketMapping[]
}

export const profileKey = (id: number) => "s3_profile_" + id
export const isProfileKey = (key: string) => /^s3_profile_\d+$/.test(key)

export function readProfile(db: any, id: number): S3Profile | undefined {
  const row = db.settings.find((s: any) => s.key === profileKey(id))
  if (!row) return
  const value = JSON.parse(row.value)
  if (
    !Array.isArray(value?.buckets) ||
    typeof value.accessKeyId !== "string" ||
    typeof value.secretAccessKey !== "string"
  )
    throw new Error("Invalid S3 profile")
  return value
}

export function writeProfile(db: any, id: number, profile?: S3Profile) {
  const key = profileKey(id)
  db.settings = db.settings.filter((s: any) => s.key !== key)
  if (profile)
    db.settings.push({
      key,
      type: "text",
      flag: 1,
      group: -1,
      help: "",
      value: JSON.stringify(profile),
    })
}

// Personal mappings are always relative to the user's current root. Recheck
// the global allowlist on every signed request, including after admin edits.
export function personalBuckets(
  user: UserPermissionObj,
  buckets: S3BucketMapping[],
  global: S3BucketMapping[],
) {
  const seen = new Set<string>()
  const resolved: S3BucketMapping[] = []
  for (const mapping of buckets) {
    const { name, path } = mapping ?? {}
    if (
      typeof name !== "string" ||
      !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(name) ||
      name.includes("..") ||
      /^\d+\.\d+\.\d+\.\d+$/.test(name) ||
      seen.has(name) ||
      typeof path !== "string" ||
      !path.startsWith("/") ||
      path.startsWith("/@s") ||
      /[\\\0]/.test(path) ||
      path.split("/").some((s) => s === "." || s === "..")
    )
      return
    seen.add(name)
    const actual = getActualPath(user, path)
    if (
      !isWithinUserRoot(user, actual) ||
      (global.length &&
        !global.some(
          (b) =>
            b.path === "/" ||
            actual === b.path ||
            actual.startsWith(b.path + "/"),
        ))
    )
      return
    resolved.push({ name, path: actual })
  }
  return resolved
}
