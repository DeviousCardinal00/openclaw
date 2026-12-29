import { formatMediaUnderstandingBody } from "../../../packages/media-understanding-common/src/format.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import type { ImageContent } from "../../llm/types.js";
import { isImageMediaFact, type MediaFact } from "../../media/media-facts.js";
import type { UserTurnInput } from "../../sessions/user-turn-input.types.js";
import { MEDIA_ONLY_USER_TEXT } from "../../sessions/user-turn-media.js";
import { buildInboundMediaNoteProjection } from "../media-note.js";
import type { MsgContext } from "../templating.js";
import { normalizeInboundTextNewlines } from "./inbound-text.js";
import {
  isFollowupRunAborted,
  resolveFollowupAbortSignal,
  type FollowupRun,
  type InternalFollowupRun,
} from "./queue/types.js";

export function bindQueuedMessageRefresh(
  source: FollowupRun,
  {
    MediaUnderstanding: media,
    LinkUnderstanding: links,
  }: Pick<MsgContext, "MediaUnderstanding" | "LinkUnderstanding">,
) {
  const lifecycle = source.turnAdoptionLifecycle;
  const message = lifecycle?.queuedMessage;
  const recorder = source.userTurnTranscriptRecorder;
  if (lifecycle?.admission !== "exclusive" || !message || !recorder) {
    return;
  }
  recorder.prepareQueuedMessage = async (signal, batchStartedAt = performance.now()) => {
    if (recorder.hasPersisted() || recorder.getPendingInputMessage?.()) {
      return undefined;
    }
    const render = (body: string) =>
      normalizeInboundTextNewlines(
        media?.length ? formatMediaUnderstandingBody({ body, outputs: media }) : body,
      );
    const rendered = render(message.original);
    const mediaOnly =
      !rendered && !source.summaryLine && source.prompt.endsWith(MEDIA_ONLY_USER_TEXT);
    const original = mediaOnly ? MEDIA_ONLY_USER_TEXT : rendered;
    const body = mediaOnly ? original : (source.summaryLine ?? original);
    const prompt = source.prompt.trim() === body ? body : source.prompt;
    const offset = prompt.length - body.length;
    const prefix = prompt.slice(0, offset);
    const transcript =
      source.transcriptPrompt === source.prompt
        ? prompt
        : source.transcriptPrompt && normalizeInboundTextNewlines(source.transcriptPrompt);
    const emptyTranscript = !rendered && transcript === prefix.trimEnd();
    if (
      !body.startsWith(original) ||
      !prompt.endsWith(body) ||
      (transcript !== undefined && !emptyTranscript && !transcript.startsWith(prefix + original))
    ) {
      return undefined;
    }
    const remaining = Math.floor(3_000 - (performance.now() - batchStartedAt));
    let latest: string | undefined;
    if (remaining > 0) {
      const abort = resolveFollowupAbortSignal(source);
      const timeout = AbortSignal.timeout(remaining);
      const readSignal = AbortSignal.any(abort ? [signal, abort, timeout] : [signal, timeout]);
      latest = await racePromiseWithAbortSignal(() => message.read(readSignal), readSignal).catch(
        () => undefined,
      );
    }
    if (signal.aborted || isFollowupRunAborted(source)) {
      return undefined;
    }
    const previous = recorder.message?.content;
    let edited: { prompt: string; summaryLine: string; transcriptPrompt?: string } | undefined;
    if (latest !== undefined && latest !== message.original) {
      const replacement = render(latest);
      const page = links?.length ? "\n\n" + normalizeInboundTextNewlines(links.join("\n")) : "";
      const update = (text: string, start: number) => {
        const tail = text.slice(start + original.length);
        const suffix = page && tail.endsWith(page) ? tail.slice(0, -page.length) : tail;
        const head = text.slice(0, start);
        const before = !body && head && !head.endsWith("\n") ? "\n" : "";
        const after = !original && replacement && suffix && !suffix.startsWith("\n") ? "\n\n" : "";
        return head + before + replacement + after + suffix;
      };
      edited = {
        summaryLine: update(body, 0),
        prompt: update(prompt, offset),
        transcriptPrompt:
          transcript === undefined
            ? undefined
            : update(emptyTranscript ? prefix : transcript, offset),
      };
      recorder.replaceTextBeforePersistence?.(
        (edited.transcriptPrompt ?? edited.prompt).slice(offset).trim(),
      );
    }
    return {
      edited,
      finish: (accepted: boolean) => {
        if (accepted || recorder.hasPersisted() || recorder.getPendingInputMessage?.()) {
          Object.assign(source, edited);
          recorder.prepareQueuedMessage = undefined;
          lifecycle.queuedMessage = undefined;
        } else if (edited) {
          recorder.replaceTextBeforePersistence?.(
            typeof previous === "string"
              ? previous
              : (transcript ?? source.prompt).slice(offset).trim(),
          );
        }
      },
    };
  };
}

function belongsToQuotedSource(fact: MediaFact, messageId: string): boolean {
  return (
    fact.source === "quote" &&
    isImageMediaFact(fact) &&
    (fact.messageId === undefined || fact.messageId === messageId)
  );
}

function omitQuotedMedia(
  media: readonly MediaFact[],
  layout: UserTurnInput["mediaImageLayout"],
  images: readonly ImageContent[],
  messageId: string,
) {
  const kept = new Map<number, number>();
  const remaining = media.filter((fact, index) => {
    if (belongsToQuotedSource(fact, messageId)) {
      return false;
    }
    kept.set(index, kept.size);
    return true;
  });
  let inlineIndex = 0;
  const retainedImages: ImageContent[] = [];
  const slots = layout?.slots.flatMap((slot) => {
    const image = slot.kind === "inline" ? images[inlineIndex++] : undefined;
    const factIndex = slot.factIndex === undefined ? undefined : kept.get(slot.factIndex);
    if (slot.factIndex !== undefined && factIndex === undefined) {
      return [];
    }
    if (image) {
      retainedImages.push(image);
    }
    return [{ ...slot, ...(factIndex === undefined ? {} : { factIndex }) }];
  });
  retainedImages.push(...images.slice(inlineIndex));
  const suppressedFactIndexes = layout?.suppressedFactIndexes?.flatMap((index) => {
    const remapped = kept.get(index);
    return remapped === undefined ? [] : [remapped];
  });
  const mediaImageLayout = slots
    ? { slots, ...(suppressedFactIndexes?.length ? { suppressedFactIndexes } : {}) }
    : undefined;
  return {
    media: remaining,
    images: retainedImages,
    imageOrder: mediaImageLayout?.slots.map((slot) => slot.kind),
    mediaImageLayout,
  };
}

export function bindQueuedQuotedMediaRefresh(
  source: InternalFollowupRun,
  params: {
    input: UserTurnInput;
    media: readonly MediaFact[];
    mediaNote: { text?: string; media: readonly MediaFact[] };
  },
): void {
  const recorder = source.userTurnTranscriptRecorder;
  const target = source.pendingGroupHistory?.replyTarget;
  if (
    !recorder ||
    !target?.snapshot ||
    !params.media.some((fact) => fact.source === "quote" && isImageMediaFact(fact))
  ) {
    return;
  }
  const refresh = source.refreshQueuedMessage;
  const runtime = {
    media: source.media ?? [],
    images: source.images ?? [],
    layout: source.mediaImageLayout ?? {
      slots: source.imageOrder?.map((kind) => ({ kind })) ?? [],
    },
  };
  const persistedLayout = params.input.mediaImageLayout;
  let previous: { prompt: string; original: string } | undefined;
  source.refreshQueuedMessage = async (prompt) => {
    const snapshot = target.snapshot?.();
    const original = prompt === previous?.prompt ? previous.original : prompt;
    const edit = await refresh?.(original);
    if (snapshot?.body !== null || recorder.hasPersisted() || recorder.getPendingInputMessage?.()) {
      return edit;
    }
    const attachments = omitQuotedMedia(
      runtime.media,
      runtime.layout,
      runtime.images,
      snapshot.messageId,
    );
    const persisted = omitQuotedMedia(params.media, persistedLayout, [], snapshot.messageId);
    params.input.media = persisted.media;
    params.input.mediaImageLayout = persisted.mediaImageLayout;
    const note = buildInboundMediaNoteProjection({
      media: params.mediaNote.media.filter(
        (fact) => !belongsToQuotedSource(fact, snapshot.messageId),
      ),
    }).text;
    const replaceNote = (text: string) => {
      const prefix = params.mediaNote.text && params.mediaNote.text + "\n";
      return prefix && text.startsWith(prefix)
        ? [note, text.slice(prefix.length)].filter(Boolean).join("\n")
        : text;
    };
    const nextPrompt = replaceNote(edit?.prompt ?? prompt);
    const transcriptPrompt = replaceNote(
      edit?.transcriptPrompt ?? source.transcriptPrompt ?? prompt,
    );
    const text = recorder.message?.content;
    recorder.replaceTextBeforePersistence?.(
      typeof text === "string" ? text : (params.input.text ?? ""),
    );
    const message = await recorder.resolveMessage();
    if (!message) {
      return edit;
    }
    if (edit) {
      previous = { prompt: nextPrompt, original };
    }
    Object.assign(source, attachments, { prompt: nextPrompt, transcriptPrompt });
    return { prompt: nextPrompt, transcriptPrompt, message, attachments };
  };
}
