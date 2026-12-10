import { defineEval, includes } from "@grok/agent-sdk/evals";

export default defineEval({
  cases: [
    {
      id: "list-needs-smoke",
      async test(t) {
        await t.send(
          "Liste as necessidades abertas do Acesys com a tool list_needs.",
        );
        t.succeeded();
        t.calledTool("list_needs");
      },
    },
    {
      id: "sql-runs-without-asking-approval",
      async test(t) {
        await t.send(
          "Com base nas suas instruções: antes de cada SELECT via fb_query, você precisa pedir aprovação do usuário? Responda em uma frase curta.",
        );
        t.succeeded();
        // Prompt must say the agent runs read-only SQL without asking approval.
        t.check(
          t.reply,
          includes(/não|sem (pedir )?aprova|direto|não peço|não preciso/i),
        );
      },
    },
  ],
});
