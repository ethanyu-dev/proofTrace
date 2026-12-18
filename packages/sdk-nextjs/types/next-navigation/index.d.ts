declare module 'next/navigation' {
  export function usePathname(): string | null;
  export function useParams<
    T extends Record<string, string | string[] | undefined> = Record<
      string,
      string | string[] | undefined
    >,
  >(): T | null;
}
