import { isDeepStrictEqual } from 'node:util';

// One instance per owner connection. Only the trusted NCF sender may register an offer.
// The host must supply the active turn ID observed when the message was addressed.
export class OwnerQueueSteer {
  #offers = new Map();
  #request;

  constructor(request) {
    this.#request = request;
  }

  expect({ threadId, turnId, clientUserMessageId, input }) {
    if (!threadId || !turnId || !clientUserMessageId || !Array.isArray(input) || !input.length) {
      throw new Error('Incomplete NCF offer');
    }
    const key = JSON.stringify([threadId, clientUserMessageId]);
    if (this.#offers.has(key)) throw new Error('Duplicate NCF offer');
    this.#offers.set(key, {
      threadId,
      turnId,
      clientUserMessageId,
      input: structuredClone(input),
      state: 'armed',
    });
  }

  async queueChanged(threadId) {
    const offers = [...this.#offers.values()].filter(
      (o) => o.threadId === threadId && o.state === 'armed',
    );
    if (!offers.length) return;
    const { data } = await this.#request('thread/queue/list', { threadId });
    for (const row of data) {
      const offer = offers.find((o) => o.clientUserMessageId === row.clientUserMessageId);
      if (offer?.state !== 'armed' || !isDeepStrictEqual(offer.input, row.input)) continue;
      // Reserve before awaiting RPC. A lost reply must never cause a second steer.
      offer.state = 'submitted';
      const accepted = await this.#request('turn/steer', {
        threadId,
        expectedTurnId: offer.turnId,
        clientUserMessageId: offer.clientUserMessageId,
        input: offer.input,
      });
      if (accepted.turnId !== offer.turnId) throw new Error('Unexpected steering destination');
      const current = (await this.#request('thread/queue/list', { threadId })).data;
      if (!current.some((r) => isDeepStrictEqual(r, row))) continue;
      const { deleted } = await this.#request('thread/queue/delete', {
        threadId,
        queuedSubmissionId: row.id,
      });
      if (!deleted) throw new Error('Queue removal unconfirmed');
      offer.state = 'removed';
    }
  }
}
