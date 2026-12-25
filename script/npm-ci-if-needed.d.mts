export type NpmCiHost = {
  readonly platform: string
  readonly arch: string
  readonly libc: "glibc" | "musl" | undefined
  readonly env: Readonly<Record<string, string | undefined>>
}

export declare function npmCiReason(directory: string, host?: NpmCiHost): string | undefined
