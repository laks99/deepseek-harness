from __future__ import annotations

from dataclasses import dataclass
from typing import Literal, TypeAlias

from pydantic import BaseModel

JsonScalar: TypeAlias = str | int | float | bool | None
JsonValue: TypeAlias = JsonScalar | dict[str, "JsonValue"] | list["JsonValue"]
JsonObject: TypeAlias = dict[str, JsonValue]

#: What the runtime found when it acted on a cancellation request:
#: ``cancelled`` an activity was in flight, ``idle`` none was, and
#: ``unknown-session`` the runtime holds no live agent for the id. Issuance
#: only; convergence follows as a ``session.status`` notification.
CancelStatus: TypeAlias = Literal["cancelled", "idle", "unknown-session"]


@dataclass(slots=True)
class Notification:
    method: str
    payload: JsonObject


@dataclass(slots=True)
class IncomingRequest:
    id: str | int
    method: str
    payload: JsonObject


class ServerInfo(BaseModel):
    name: str | None = None
    version: str | None = None


class InitializeResponse(BaseModel):
    serverInfo: ServerInfo | None = None
