import { getEncoding, type TiktokenEncoding } from "js-tiktoken";
import { toTextContent } from "../lib/utils";
import type { ChatMessage, TokenCountingConfig } from "../types";

export class TokenCounter {
  private readonly encoder;

  constructor(private readonly config: TokenCountingConfig) {
    this.encoder = getEncoding(this.config.encoding as TiktokenEncoding);
  }

  countText(text: string): number {
    if (!text) {
      return 0;
    }

    return this.encoder.encode(text).length;
  }

  countMessage(message: ChatMessage): number {
    return this.countText(toTextContent(message.content)) + this.config.per_message_overhead;
  }

  countMessages(messages: ChatMessage[]): number {
    return messages.reduce((total, message) => total + this.countMessage(message), 0);
  }
}
