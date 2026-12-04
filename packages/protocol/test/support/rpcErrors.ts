import { RpcError } from "../../src/errors"

/** Runs `fn` and returns the RpcError it throws; anything else thrown, or nothing, fails the test. */
export function thrownRpcError(fn: () => unknown): RpcError {
  try {
    fn()
  } catch (err) {
    if (err instanceof RpcError) return err
    throw err
  }
  throw new Error("expected an RpcError, but nothing was thrown")
}

/** Waits for `promise` to reject and returns its RpcError; any other outcome fails the test. */
export async function rejectedRpcError(promise: Promise<unknown>): Promise<RpcError> {
  try {
    await promise
  } catch (err) {
    if (err instanceof RpcError) return err
    throw err
  }
  throw new Error("expected an RpcError, but the promise resolved")
}
