// How the app names workspace roles.
import type { Role } from "@filigree/domain";

export const ROLE_NAME: Record<Role, string> = { owner: "Owner", admin: "Admin", member: "Member", viewer: "Viewer" };

/** `an admin`, `a member`. */
export const withArticle = (role: Role): string => `${role === "owner" || role === "admin" ? "an" : "a"} ${ROLE_NAME[role].toLowerCase()}`;
