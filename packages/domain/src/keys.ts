const PROJECT_KEY = /^[A-Z][A-Z0-9]{1,9}$/;

export function isValidProjectKey(key: string): boolean {
  return PROJECT_KEY.test(key);
}

export function formatIssueKey(projectKey: string, n: number): string {
  return `${projectKey}-${n}`;
}
