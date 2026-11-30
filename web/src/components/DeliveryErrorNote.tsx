import type { Session } from '../types';
import { deliveryTitle } from '../lib/rowMark';
import { dismissDeliveryError } from '../api';

/**
 * A prompt to this session finally failed (Session.deliveryError): the reason,
 * who sent it and when, and a dismiss (the next poll drops the note). Kept
 * this small on purpose: the Overview is in the entry chunk (lazyPanels).
 */
export default function DeliveryErrorNote({ session }: { session: Pick<Session, 'id' | 'deliveryError'> }) {
  const title = deliveryTitle(session);
  return title && (
    <div className="delivery-err" role="alert">
      <span>{title}</span>
      <button className="mini-btn" onClick={() => dismissDeliveryError(session.id).catch(() => {})}>Dismiss</button>
    </div>
  );
}
