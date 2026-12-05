import { describe, expect, it } from 'vitest';
import { envelopeSchema, eventSchemas, parsePayload, upcastAnswerKeyPublished, routingKey, QUEUES } from '../src';

describe('event contracts', () => {
  it('validates an envelope and rejects malformed ones', () => {
    const ok = { eventId: crypto.randomUUID(), type: 'payment.succeeded', version: 1, occurredAt: new Date().toISOString(), producer: 'application-service', correlationId: 'c', causationId: null, traceId: 't', payload: {} };
    expect(envelopeSchema.safeParse(ok).success).toBe(true);
    expect(envelopeSchema.safeParse({ ...ok, eventId: 'nope' }).success).toBe(false);
    expect(envelopeSchema.safeParse({ ...ok, version: 0 }).success).toBe(false);
  });
  it('payload schemas reject bad data (money must be integer paise)', () => {
    expect(() => parsePayload('payment.succeeded.v1', { applicationId: 'a', paymentId: 'p', amountPaise: 500.5, waived: false })).toThrow();
    expect(parsePayload('payment.succeeded.v1', { applicationId: 'a', paymentId: 'p', amountPaise: 50000, waived: false }).amountPaise).toBe(50000);
  });
  it('old (v1) and new (v2) answer-key events are both consumable via upcast', () => {
    const v1 = { examId: 'e', shiftId: 's', answerKeyVersionId: 'k', version: 3 };
    const v2 = { ...v1, reason: 'objection accepted', changedQuestions: [4, 9] };
    expect(upcastAnswerKeyPublished(1, v1).changedQuestions).toEqual([]);
    expect(upcastAnswerKeyPublished(2, v2).changedQuestions).toEqual([4, 9]);
    expect(() => upcastAnswerKeyPublished(2, v1)).toThrow(); // v1 payload is NOT a valid v2
  });
  it('v1 consumers tolerate unknown extra fields (additive change is compatible)', () => {
    expect(parsePayload('answerkey.published.v1', { examId: 'e', shiftId: 's', answerKeyVersionId: 'k', version: 1, extra: true }).version).toBe(1);
  });
  it('every catalogue key is `<type>.v<version>` and routing keys match', () => {
    for (const key of Object.keys(eventSchemas)) {
      const m = /^(.+)\.v(\d+)$/.exec(key);
      expect(m).not.toBeNull();
      expect(routingKey(m![1]!, Number(m![2]))).toBe(key);
    }
  });
  it('every queue binding pattern matches at least one catalogue event', () => {
    const keys = Object.keys(eventSchemas);
    for (const q of Object.values(QUEUES)) for (const b of q.bindings) {
      const re = new RegExp(`^${b.replace(/\./g, '\\.').replace('*', '[^.]+')}$`);
      expect(keys.some((k) => re.test(k.replace(/\.v\d+$/, '.v1')) || re.test(k)), `${q.name}:${b}`).toBe(true);
    }
  });
});
