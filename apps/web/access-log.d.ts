export declare const REDACTED: string
export declare function redactUrl(url: string | undefined): string
export declare function redactAccessLogUrls(morgan: {
  token: (
    name: string,
    callback: (req: { originalUrl?: string; url?: string }) => string,
  ) => unknown
}): void
