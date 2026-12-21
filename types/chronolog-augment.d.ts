// A query's result type is generic over an unknown shape (`query<T = unknown>`), and the OS's own
// topics answer plain JSON that callers read by field. Declare the untyped form first so
// `(await app.query('os/dev', null)).results` checks; `app.query<Shape>(...)` stays available.
import '@chronolog/peer-session'
declare module '@chronolog/peer-session' {
  interface LogApplicationSession {
    query(topic: string, input?: unknown): Promise<any>
  }
  // The same for the session underneath: `session.query(domain, topic, input)`.
  interface LogSession {
    query(domain: string, topic: string, input?: unknown): Promise<any>
  }
}

// Each vendored package declares its own copy of `ContentAddressedStore` (a class with private members), so
// `seedStandardModules` imported from '@chronolog/materializer' rejects the `app.cas` of '@chronolog/peer-session'.
// Both are the same runtime class: accept any store.
import '@chronolog/materializer'
declare module '@chronolog/materializer' {
  function seedStandardModules(cas: any): Promise<Record<string, string>>
}
