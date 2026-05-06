export const dynamic = "force-dynamic";

const ALLOWED_TARGETS = new Set(["8080", "8081"]);

type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

type RequestBody = {
  target?: string;
  messages?: ChatMessage[];
  temperature?: number;
};

export async function POST(req: Request) {
  let body: RequestBody;
  try {
    body = await req.json();
  } catch {
    return new Response("invalid json", { status: 400 });
  }

  const { target, messages, temperature } = body;

  if (!target || !ALLOWED_TARGETS.has(target)) {
    return new Response("invalid target", { status: 400 });
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    return new Response("messages required", { status: 400 });
  }

  const upstream = await fetch(
    `http://localhost:${target}/v1/chat/completions`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        messages,
        temperature: temperature ?? 0.7,
        stream: true,
      }),
      signal: req.signal,
    },
  ).catch((err) => {
    return new Response(`upstream connect error: ${err.message}`, {
      status: 502,
    });
  });

  if (upstream instanceof Response && upstream.status !== 200) {
    return upstream;
  }
  if (!(upstream instanceof Response) || !upstream.body) {
    return new Response("no upstream body", { status: 502 });
  }

  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const reader = upstream.body.getReader();

  // Normalize llama-server output to a single text stream:
  // - delta.content: passed through.
  // - delta.reasoning_content: wrapped in <think>...</think>.
  // The client splits <think> blocks for display.
  let inReason = false;

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let buffer = "";
      const emit = (s: string) => {
        if (s) controller.enqueue(encoder.encode(s));
      };
      const switchTo = (reason: boolean) => {
        if (inReason === reason) return;
        emit(reason ? "<think>" : "</think>");
        inReason = reason;
      };
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            switchTo(false);
            controller.close();
            return;
          }
          buffer += decoder.decode(value, { stream: true });

          let idx: number;
          while ((idx = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, idx).trim();
            buffer = buffer.slice(idx + 1);
            if (!line.startsWith("data:")) continue;
            const payload = line.slice(5).trim();
            if (payload === "[DONE]") {
              switchTo(false);
              controller.close();
              return;
            }
            try {
              const json = JSON.parse(payload);
              const delta = json?.choices?.[0]?.delta ?? {};
              const reasoning: string | undefined = delta.reasoning_content;
              const content: string | undefined = delta.content;
              if (reasoning) {
                switchTo(true);
                emit(reasoning);
              }
              if (content) {
                switchTo(false);
                emit(content);
              }
            } catch {
              // skip malformed chunk
            }
          }
        }
      } catch (err) {
        controller.error(err);
      }
    },
    cancel(reason) {
      reader.cancel(reason).catch(() => {});
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
