"""Wire protocol shared with the view runtime (js/src/protocol.ts). Keep the two in sync."""

PROTOCOL_VERSION = 1

#: Key under which a widget tool result's ``structuredContent`` carries the payload.
RESULT_KEY = "anymcpapp"

#: App-only tool the view calls to deliver comm messages.
COMM_TOOL = "anymcpapp_comm"

#: Model-visible tool to read an instance's current state.
GET_STATE_TOOL = "anymcpapp_get_state"
