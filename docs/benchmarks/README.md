# Benchmark exploratório Ponytail

Os [ajustes e resultados da versão 0.2.4](efficiency-v2.md) usam corpus v2 e duas rodadas autorizadas. Esta página preserva a medição histórica do corpus v1.

Executado em 20 de outubro de 2026: 12 flows, seis tarefas, uma rodada, codex-cli 0.163.0, modelo gpt-6.1-sol, esforço high. Codex desenvolveu e revisou. Plugins, hooks e descoberta de skills do host ficaram desativados; cada run teve banco independente e no máximo três iterações.

Os resultados medem o checkout identificado como SDK 0.1.16 no JSON original. A preparação da release 0.2.3 integrou as mudanças posteriores da main, incluindo seus prompts compactos, roteamento Jev e plugin RODS existente. O benchmark real não foi repetido após essa integração; os percentuais abaixo descrevem somente a execução original.

| Caso | Tokens controle | Tokens Ponytail | Variação | Testes independentes |
| --- | ---: | ---: | ---: | --- |
| pagination | 158,915 | 205,320 | +29.2% | passou nos dois |
| path-validation | 201,316 | 210,366 | +4.5% | passou nos dois |
| partial-telemetry | 130,308 | 174,235 | +33.7% | passou nos dois |
| cli-text-json | 252,805 | 306,883 | +21.4% | falhou nos dois |
| caller-contract | 186,301 | 189,963 | +2.0% | passou nos dois |
| alias-refactor | 148,966 | 206,719 | +38.8% | passou nos dois |

Total de entrada + saída: **1,078,611 → 1,293,486 tokens (+19.9%)**. Telemetria completa em todos os pares. Foram aprovados cinco de seis runs em cada grupo; o caso CLI atingiu o limite de iterações nos dois. Esse caso tem um conflito: a tarefa exige objeto original, enquanto a aceitação exige string serializada. No tratamento, a primeira implementação passou no gate; o reviewer pediu o objeto conforme a tarefa, e a aceitação passou a falhar. Essa falha não pode ser atribuída somente ao adapter.

A [auditoria por etapa e das integrações](ponytail-audit.md), com [agregação verificável](analysis-by-stage.json), localizou 90,6% do saldo adicional na revisão e 99,4% na entrada. Excluindo o caso CLI conflitante, o aumento continua em 19,47%. A auditoria também registra lacunas reproduzidas de deduplicação, detecção de conflitos e preservação da telemetria; os resultados originais foram mantidos.

Esta rodada **não demonstrou economia**. Ponytail continua opcional e desligado por padrão no flow. Uma rodada com fixtures pequenas e contexto fixo da CLI não permite generalizar para outros projetos, modelos ou tamanhos de tarefa. Tokens de entrada podem incluir cache; não estimamos cobrança sem tarifas explícitas. Custos permanecem indisponíveis, não zero.

Os [resultados brutos](flow-results.json) incluem etapas, duração, modelos, iterações, erros e patches/worktrees recuperáveis dos runs não aprovados. Os testes de aceitação ficam fora da worktree do agente. O manifesto dos casos está em [flow-cases-v1.mjs](../../benchmarks/flow-cases-v1.mjs). Versão do corpus: 1. O hash do executor de flow foi registrado no início da execução.

## Custo fixo de texto

Contagem offline com js-tiktoken 1.0.21 e o200k_base:

| Texto | Tokens |
| --- | ---: |
| Metadados modelados das três skills, Codex | 166 |
| Metadados modelados das três skills, Claude | 104 |
| Corpo Ponytail carregado sob demanda, com atribuição | 529 |
| Corpo ponytail-review, com atribuição | 233 |
| Corpo ponytail-debt, com atribuição | 219 |
| Projeção permanente off / lite / full, por target | 0 / 101 / 497 |
| Injeção por chamada develop ou patch | 510 |
| Injeção por chamada review | 214 |

Os [dados completos](context-cost.json) registram hashes, encoding e versão. Metadados são uma representação dos campos documentados, não uma captura do prompt privado do host. Os valores para Claude usam o mesmo encoding para comparação, não seu tokenizer. Não somar os dois targets como se fossem carregados juntos; uma skill invocada pode continuar no contexto de turnos posteriores.

## Reproduzir

Execute na raiz do checkout:

```bash
npm run build
npm run validate:plugin
npm run benchmark:context -- --output docs/benchmarks/context-cost.json
npm run benchmark:flow -- --model gpt-6.1-sol --effort high --output docs/benchmarks/flow-results.json
```

O runner atual congela os arquivos executáveis do SDK em um diretório temporário antes da primeira chamada e aceita --prices para tarifas nominais opcionais. Os caminhos temporários nos resultados são evidência da sessão original e podem deixar de existir.
