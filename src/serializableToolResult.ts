/**
 * A tool's result as it is, once it is known to serialize to JSON.
 *
 * The SDK serializes a response only as it sends it, and a value JSON cannot
 * hold, such as a `bigint` ID from a database row or an object that refers to
 * itself, made that throw after the request was marked answered: nothing was
 * sent, and the client waited on the call until its own timeout gave up
 * (fastmcp#754). Thrown here instead, the failure reaches the client as the
 * tool's error result.
 */
export const serializableToolResult = <T>(result: T, toolName: string): T => {
  try {
    JSON.stringify(result);
  } catch (error) {
    throw new Error(
      `Tool "${toolName}" returned a result that cannot be serialized as JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }

  return result;
};
