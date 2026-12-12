import { z } from "zod";

export const issueTitle = z.string().trim().min(1).max(255);
export const issueDescription = z.string().max(100_000);
