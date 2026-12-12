import type { Role } from "./roles";

export type WorkflowStateCategory =
  | "backlog"
  | "unstarted"
  | "started"
  | "completed"
  | "canceled";

export const DEFAULT_WORKFLOW_STATES: ReadonlyArray<{
  name: string;
  category: WorkflowStateCategory;
}> = [
  { name: "Backlog", category: "backlog" },
  { name: "Todo", category: "unstarted" },
  { name: "In Progress", category: "started" },
  { name: "Done", category: "completed" },
  { name: "Canceled", category: "canceled" },
];

// Entity types are the wire format: one camelCase field per Task 1.5 column.
// Timestamps are epoch milliseconds (INTEGER columns).

export interface Project {
  id: string;
  key: string;
  name: string;
  visibility: "workspace" | "private";
  createdAt: number;
  /** null while the project is active. */
  archivedAt: number | null;
}

export interface ProjectMember {
  projectId: string;
  userId: string;
}

export interface Member {
  userId: string;
  role: Role;
  name: string;
  /** null when the member has no avatar. */
  image: string | null;
  joinedAt: number;
}

export interface WorkflowState {
  id: string;
  projectId: string;
  name: string;
  category: WorkflowStateCategory;
  position: number;
}

export interface Issue {
  id: string;
  projectId: string;
  number: number;
  title: string;
  description: string;
  stateId: string;
  /** null when unassigned. */
  assigneeId: string | null;
  creatorId: string;
  createdAt: number;
  updatedAt: number;
}

export type IssuePatch = Partial<Pick<Issue, "title" | "description" | "stateId" | "assigneeId">>;
