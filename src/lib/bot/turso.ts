export type SqlValue = string | number | null;
export type SqlStmt = { sql: string; args?: SqlValue[] };
export type SqlResult<Row = Record<string, unknown>> = { rows: Row[]; changes: number };
type Cell = { type: string; value?: string | number };
type WireResult = { cols: { name: string }[]; rows: Cell[][]; affected_row_count: number };
type BatchResult = { step_results: (WireResult | null)[]; step_errors: ({ message: string } | null)[] };

export type TursoDb = {
  <Row = Record<string, unknown>>(sql: string, args?: SqlValue[]): Promise<SqlResult<Row>>;
  transaction(statements: SqlStmt[]): Promise<SqlResult[]>;
  configured: boolean;
};

function wireStmt({ sql, args = [] }: SqlStmt) {
  return {
    sql,
    want_rows: true,
    named_args: [],
    args: args.map(v =>
      v === null ? { type: "null" } : { type: typeof v === "number" ? "integer" : "text", value: String(v) },
    ),
  };
}

function unpack<Row>(result: WireResult): SqlResult<Row> {
  return {
    rows: result.rows.map(
      row =>
        Object.fromEntries(
          row.map((cell, i) => [
            result.cols[i]!.name,
            cell.type === "null"
              ? null
              : (cell.type === "integer" && Number.isSafeInteger(Number(cell.value))) || cell.type === "float"
                ? Number(cell.value)
                : cell.value,
          ]),
        ) as Row,
    ),
    changes: result.affected_row_count,
  };
}

export function createTursoDb(env: Record<string, string | undefined>): TursoDb {
  const url = env.TURSO_DATABASE_URL?.replace(/^libsql:\/\//, "https://").replace(/\/+$/, "");
  const token = env.TURSO_AUTH_TOKEN;
  const configured = Boolean(url && token);

  async function send<T>(operation: object): Promise<T> {
    if (!url || !token) throw new Error("turso is not configured");
    const response = await fetch(url + "/v2/pipeline", {
      method: "POST",
      signal: AbortSignal.timeout(20_000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ requests: [operation, { type: "close" }] }),
    });
    if (!response.ok) throw new Error("Turso HTTP " + response.status);
    const body = (await response.json()) as {
      results: ({ response: { result: T } } | { error: { message: string } })[];
    };
    const first = body.results[0];
    if (!first || "error" in first) throw new Error(first?.error.message ?? "turso returned no result");
    return first.response.result;
  }

  async function query<Row = Record<string, unknown>>(sql: string, args?: SqlValue[]) {
    return unpack<Row>(await send<WireResult>({ type: "execute", stmt: wireStmt({ sql, args }) }));
  }

  return Object.assign(query, {
    configured,
    async transaction(statements: SqlStmt[]) {
      if (!statements.length) return [];
      const writes = [{ sql: "BEGIN IMMEDIATE" }, ...statements, { sql: "COMMIT" }];
      const steps: object[] = writes.map((stmt, index) => ({
        stmt: wireStmt(stmt),
        ...(index ? { condition: { type: "ok", step: index - 1 } } : {}),
      }));
      steps.push({
        stmt: wireStmt({ sql: "ROLLBACK" }),
        condition: {
          type: "and",
          conds: [{ type: "ok", step: 0 }, { type: "not", cond: { type: "ok", step: writes.length - 1 } }],
        },
      });
      const batch = await send<BatchResult>({ type: "batch", batch: { steps } });
      if (batch.step_errors.some(Boolean) || !batch.step_results[writes.length - 1]) {
        throw new Error("turso transaction failed");
      }
      return batch.step_results.slice(1, writes.length - 1).map(r => {
        if (!r) throw new Error("turso transaction step skipped");
        return unpack<Record<string, unknown>>(r);
      });
    },
  });
}
