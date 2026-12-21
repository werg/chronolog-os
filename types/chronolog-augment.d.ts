import '@chronolog/peer-session'
declare module '@chronolog/peer-session' {
  interface LogApplicationSession {
    query(topic: string, input?: unknown): Promise<any>
  }
}
