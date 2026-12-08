import type { TokenAuth } from "../auth.js";
import type { AutoApprover } from "../autoapprove.js";
import type { BoardStore } from "../boards.js";
import type { FavoritesController } from "../controller.js";
import type { RecordStore } from "../records.js";
import type { HostManager } from "../hostManager.js";
import type { LocalUsage } from "../localusage.js";
import type { Notifier } from "../notify.js";
import type { Storage } from "../storage.js";
import type { TimelineCache } from "../timelineCache.js";
import type { Automation } from "../automation.js";
import type { ThumbStore } from "../thumbs.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Any = Record<string, any>;

/** What every route module gets: the hub's stores and services, created once in index.ts. */
export interface Ctx {
  manager: HostManager;
  boards: BoardStore;
  thumbs: ThumbStore;
  storage: Storage;
  localUsage: LocalUsage;
  autoApprover: AutoApprover;
  notifier: Notifier;
  /** Sends the current boards to every open browser. */
  publishBoards: () => void;
  auth: TokenAuth;
  /** Runs the favorites controller's hub requests. */
  controller: FavoritesController;
  /** 메모장, 아이디어, 위키. */
  records: RecordStore;
  timelineCache: TimelineCache;
  automation: Automation;
}
