// A query's result type is generic over an unknown shape (`query<T = unknown>`), and the OS's own
// topics answer plain JSON that callers read by field. Declare the typed default as
// `Record<string, unknown>` so callers can check fields while `app.query<Shape>(...)` stays available.
import '@chronolog/peer-session'
declare module '@chronolog/peer-session' {
  interface LogApplicationSession {
    query<T = Record<string, unknown>>(topic: string, input?: unknown): Promise<T>
  }
  // The same for the session underneath: `session.query(domain, topic, input)`.
  interface LogSession {
    query<T = Record<string, unknown>>(domain: string, topic: string, input?: unknown): Promise<T>
  }
}

// Each vendored package declares its own copy of `ContentAddressedStore` (a class with private members), so
// `seedStandardModules` imported from '@chronolog/materializer' rejects the `app.cas` of '@chronolog/peer-session'.
// Both share the same runtime store contract.
import '@chronolog/materializer'
declare module '@chronolog/materializer' {
  function seedStandardModules(cas: unknown): Promise<Record<string, string>>
}
