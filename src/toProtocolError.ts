import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";

/**
 * What a resource, prompt or completion handler threw, as the error to answer
 * the request with: a `ProtocolError` as it is, since that is the handler
 * choosing its code, and anything else as an internal error (-32603) with its
 * message.
 *
 * The SDK answers with an error's own numeric `code` when it has one, and
 * plenty of ordinary errors do: a `fetch` aborted by `AbortSignal.timeout()`
 * throws a `DOMException` with `code` 23, gRPC clients use 5 or 14, the
 * MongoDB driver 11000. Passed through, each reached the client as the
 * JSON-RPC error code, with whatever `data` the error carried — `23` for an
 * upstream that timed out, which a client branching on the code misreads.
 *
 * A tool needs none of this: the SDK answers anything its `execute` throws
 * with an `isError` result.
 */
export const toProtocolError = (error: unknown): ProtocolError =>
  error instanceof ProtocolError
    ? error
    : new ProtocolError(
        ProtocolErrorCode.InternalError,
        error instanceof Error ? error.message : String(error),
      );
