/** An error as a person should read it: IPC rejections arrive as "Error invoking remote method '…': Error: <message>". */
export function plainError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  return message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "")
}
