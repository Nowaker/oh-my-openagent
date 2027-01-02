# The todo reminder after a background result

By [`ses_d5c9230c6ffex3nvkIMjBWedmH`](https://portal.vibeterm.mini.ts.nowaker.net/session/ses_d5c9230c6ffex3nvkIMjBWedmH), branch `reminder-after-result-0109`, ordered by coordinator [`ses_d63d4bd4cffe1wuhnRs1HsBQAu`](https://portal.vibeterm.mini.ts.nowaker.net/session/ses_d63d4bd4cffe1wuhnRs1HsBQAu).

A session with open todos got no reminder after the turn that read a background result. That turn's `session.idle` reaches the background manager first, which starts reading the history to settle the notice's receipt, and then the reminder, which found the receipt still open and left the session alone as if a background task ran. Nothing asked again. It was the same before the short notices (`974c66e3e8`).

The reminder now leaves one question with the manager (`onceParentWakeSettled`) and runs its usual checks again once nothing is owed to the session any more.
Each way a wake, a receipt or a preparation ends reports itself where it is kept, in `ParentWakePendingQueue` and `ParentWakeDispatchedTracker` (`onWakeGone`), and the manager looks a moment later, so that a notice that is sent again still counts as owed.

- At most one reminder for each time a session went idle, however many results that turn read. A turn that starts first takes the question over, and so does any later idle.
- The second look goes through every check of the first, so there is none after a person's Stop, for a session whose host refuses it (a coordinator), or while another background task runs.
- A result stored without a turn (`wake: none`) that is still on its way when the session goes idle is followed by the reminder too, once it is stored. With a task still running at that moment nothing is asked again when it ends quietly, as before.
- A result that arrives without a turn during the two seconds of the countdown still costs that reminder, as before.

The reminder also asks once more right before it is sent. Before, a person's Stop, `/stop-continuation` or a new turn that was reported while the prompt gate made its last look at the session came too late, and the reminder went out. Those, an error that ends the turn for good and the session's deletion now raise a counter (`withdrawCount`), and a reminder whose counter has moved since its countdown ended is not sent. An ordinary update of a message or part still cancels a running countdown but doesn't count: it can be the closing update of the answer that has just ended, and nothing would ask again. The start of a turn cancels a countdown by itself too, no longer only its first message.
