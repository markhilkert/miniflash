// Providers treat all card and draft text as data. Return concise, plain-text
// observations about what's correct or missing, never a spaced-repetition grade.
export type DueAnswerFeedback = (input: {
  question: string;
  reference: string;
  answer: string;
  signal: AbortSignal;
}) => Promise<string>;

export async function requestAnswerFeedback(
  provider: DueAnswerFeedback,
  input: Omit<Parameters<DueAnswerFeedback>[0], 'signal'>,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  // Bound the server's wait even when a provider neglects cancellation.
  let dispose = () => {};
  const stopped = new Promise<never>((_resolve, reject) => {
    const rejectOnAbort = () => reject(signal.reason);
    signal.addEventListener('abort', rejectOnAbort, { once: true });
    dispose = () => signal.removeEventListener('abort', rejectOnAbort);
  });
  try {
    const output = await Promise.race([provider({ ...input, signal }), stopped]);
    if (typeof output !== 'string' || !output.trim() || !output.isWellFormed() || output.length > 2000) {
      throw new Error('Invalid feedback.');
    }
    return output.trim();
  } finally {
    dispose();
  }
}
