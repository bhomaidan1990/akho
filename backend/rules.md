# Backend protocol rules

Whenever a new protocol message is added to the `shared/protocol/` or `backend/protocol/` directory, check the following:

- Its type is defined correctly.
- The handler belongs in `backend/core.ts` for engine messages, in `useWebviewListener` for chat messages, or in the desktop engine messenger for IDE messages.
- It does not duplicate functionality from another message type that already exists.
