export interface ServerSentEvent {
  event: string;
  data: string;
}

/** Splits a byte stream into server-sent events. */
export async function* decodeEvents(
  chunks: AsyncIterable<Uint8Array>,
): AsyncGenerator<ServerSentEvent, void, undefined> {
  const decoder = new TextDecoder();
  // the parts of an unfinished line, joined once, so that long lines stay cheap
  let parts: string[] = [];
  let event = "";
  let data: string[] = [];
  for await (const chunk of chunks) {
    const lines = decoder.decode(chunk, { stream: true }).split("\n");
    for (let i = 0; i < lines.length; i++) {
      parts.push(lines[i] ?? "");
      if (i === lines.length - 1) break;
      const line = parts.join("").replace(/\r$/, "");
      parts = [];
      if (line === "") {
        if (data.length > 0) yield { event: event || "message", data: data.join("\n") };
        event = "";
        data = [];
        continue;
      }
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
      if (field === "event") event = value;
      else if (field === "data") data.push(value);
    }
  }
}
