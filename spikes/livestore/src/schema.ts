import { Events, makeSchema, Schema, State } from '@livestore/livestore'

// One LiveStore store = one event log = one sync Durable Object (keyed by storeId).
export const tables = {
  issues: State.SQLite.table({
    name: 'issues',
    columns: {
      id: State.SQLite.text({ primaryKey: true }),
      projectId: State.SQLite.text(),
      title: State.SQLite.text({ default: '' }),
      // Server-assigned key (Criterion d). Null until something fills it in.
      key: State.SQLite.text({ nullable: true }),
    },
    indexes: [{ name: 'idx_issues_project', columns: ['projectId'] }],
  }),
}

export const events = {
  issueCreated: Events.synced({
    name: 'v1.IssueCreated',
    schema: Schema.Struct({
      id: Schema.String,
      projectId: Schema.String,
      title: Schema.String,
      key: Schema.optional(Schema.String),
    }),
  }),
  issueTitleChanged: Events.synced({
    name: 'v1.IssueTitleChanged',
    schema: Schema.Struct({ id: Schema.String, title: Schema.String }),
  }),
}

const materializers = State.SQLite.materializers(events, {
  // VITE_CREATE_ON_CONFLICT=ignore is a build-time variant for the (d) experiment: it tests whether
  // the client gets stuck because its re-based duplicate IssueCreated hits the primary key.
  'v1.IssueCreated': ({ id, projectId, title, key }) =>
    import.meta.env.VITE_CREATE_ON_CONFLICT === 'ignore'
      ? tables.issues.insert({ id, projectId, title, key: key ?? null }).onConflict('id', 'ignore')
      : tables.issues.insert({ id, projectId, title, key: key ?? null }),
  'v1.IssueTitleChanged': ({ id, title }) => tables.issues.update({ title }).where({ id }),
})

const state = State.SQLite.makeState({ tables, materializers })

export const schema = makeSchema({ events, state })
