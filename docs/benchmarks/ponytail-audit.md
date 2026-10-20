# Auditoria de consumo e integração Ponytail

Registro histórico anterior aos ajustes. A implementação e a validação da versão 0.2.4 estão em [efficiency-v2.md](efficiency-v2.md); os números e achados abaixo permanecem preservados.

Análise dos 12 runs existentes, realizada em 2026-10-20. Nenhuma nova chamada real de modelo. Resultados originais preservados em `flow-results.json`; agregação com hash da fonte em `analysis-by-stage.json`.

## Resultado por etapa

Tokens = entrada + saída; testes locais e revisões sintéticas do gate não são chamadas de LLM.

| Etapa | Chamadas controle → Ponytail | Controle | Ponytail | Diferença | Variação |
| --- | ---: | ---: | ---: | ---: | ---: |
| Desenvolvimento | 6 → 6 | 661.213 | 716.126 | +54.913 | +8,3% |
| Revisão LLM | 5 → 6 | 246.173 | 440.858 | +194.685 | +79,1% |
| Correções | 2 → 2 | 171.225 | 136.502 | −34.723 | −20,3% |
| Total | 13 → 14 | 1.078.611 | 1.293.486 | +214.875 | +19,9% |

A revisão representa 90,6% do saldo adicional; isso é decomposição contábil, não prova causal. Há uma revisão extra no grupo Ponytail. A entrada cresceu de 1.067.115 para 1.280.754 (+213.639); a saída, de 11.496 para 12.732 (+1.236). Portanto, 99,4% do saldo está na entrada. A duração somada das etapas LLM passou de 401,8 para 458,5 segundos (+14,1%).

| Caso | Develop controle → Ponytail | Review controle → Ponytail | Patch controle → Ponytail | Delta total |
| --- | ---: | ---: | ---: | ---: |
| Paginação | 109.554 → 140.319 | 49.361 → 65.001 | 0 → 0 | +46.405 |
| Caminhos | 134.695 → 104.722 | 66.621 → 105.644 | 0 → 0 | +9.050 |
| Telemetria parcial | 81.228 → 106.748 | 49.080 → 67.487 | 0 → 0 | +43.927 |
| CLI texto/JSON | 81.580 → 103.401 | 0 → 66.980 | 171.225 → 136.502 | +54.078 |
| Contrato entre callers | 137.214 → 122.033 | 49.087 → 67.930 | 0 → 0 | +3.662 |
| Aliases | 116.942 → 138.903 | 32.024 → 67.816 | 0 → 0 | +57.753 |

Mesmo excluindo o caso CLI conflitante, o total passa de 825.806 para 986.603 (+19,47%). Nesses cinco pares há exatamente dez chamadas por grupo; desenvolvimento cresce 5,7% e revisão, 51,9%. O problema do caso CLI não explica sozinho o resultado.

## O que explica o aumento — e o que ainda não é observável

1. **Maior consumo na revisão é comprovado.** Todos os cinco pares aprovados tiveram revisão mais cara com Ponytail. Suas regras pedem investigação de callers, dependências e testes (`src/services/ponytail-content.ts:35`). Os resumos registram verificações adicionais e buscas por callers/testes inexistentes. Isso é compatível com mais investigação e repetição de contexto; os resumos não permitem contar ferramentas ou leituras repetidas.
2. **A passagem de evidência entre etapas é incompleta.** O developer é orientado a testar, o sistema testa novamente e o reviewer recebe somente `testCommand: passed`, sem comando, saída ou cobertura (`src/commands/flow.ts:81`, `:166`, `:190`). O resumo do developer também não é passado ao reviewer. No caso de paginação, o reviewer Ponytail declarou que os testes de aceitação estavam indisponíveis; no de aliases, declarou não haver testes no repositório. O runner guarda a aceitação fora da worktree. Essa falta de evidência favorece redescoberta e verificações paralelas.
3. **O caso CLI contém um conflito real de contrato.** A tarefa exige que `renderReport(data, 'json')` devolva o objeto original; a aceitação faz `JSON.parse(renderReport(...))`, exigindo string (`benchmarks/flow-cases.mjs:25`, `:28`). Ponytail inicialmente implementou a versão serializada e passou no gate; o reviewer pediu o objeto, corretamente segundo o texto da tarefa, e o gate passou a falhar. O controle implementou o objeto desde o início e falhou. Ambos gastaram três iterações. Não é correto atribuir esse fracasso a uma perda de qualidade causada pelo adapter.
4. **Sessões são reiniciadas por etapa.** `runAgent` inicia uma CLI nova, com `--ephemeral` no Codex (`src/services/agent-runner.ts:125`). As correções recebem tarefa, findings e diff, mas perdem investigação e evidência já obtidas. Isso preserva isolamento, porém pode repetir exploração. Não convém juntar developer e reviewer em uma sessão apenas para economizar: a independência da revisão é uma propriedade útil.
5. **O texto fixo é pequeno comparado ao saldo, mas pode ser reprocessado.** O contador offline confirma 510 tokens por develop/patch e 214 por review. Somados uma vez por chamada Ponytail, são 5.364 tokens, equivalentes a 2,5% do saldo adicional. Essa soma não mede o custo efetivo do prefixo ao longo de interações com ferramentas. Não se pode concluir que os outros 97,5% vieram exclusivamente de ferramentas.

O executor preserva somente a mensagem final e os totais, descartando o stream de eventos (`src/services/agent-runner.ts:140`). Não há rastros por ferramenta nos resultados originais. Não é possível recuperar quantas buscas, releituras ou testes produziram cada parcela. Também não há separação persistida entre entrada nova e cache. O aumento de volume não equivale automaticamente a aumento de 19,9% na cobrança.

## Pontas soltas reproduzidas fora do benchmark

Estes problemas não explicam os runs registrados: hooks, skills do host e projeções estavam desativados nos dois grupos.

| Problema | Evidência reproduzida | Ajuste indicado |
| --- | --- | --- |
| Repetição sem progresso | Fixture sem qualquer mudança e gate com a mesma falha realizou três chamadas até `max_iterations`. | Guardar fingerprint do patch + comando/configuração do gate + erro; interromper repetição sem progresso com estado explícito e patch recuperável. Não interromper só porque o texto do erro se repete quando o patch continua mudando. |
| Conflito Claude não detectado | Com Ponytail habilitado e hook Caveman em `.claude/settings.local.json`, `ponytailConflict` retornou `none`. Só `settings.json` é consultado (`src/services/adapters.ts:300`). | Cobrir fontes de hooks efetivamente carregadas, incluindo configuração local e plugins ativos; manter instalação distinta de ativação, sem modificar configuração externa. |
| Supressão limitada à raiz | Durante `withoutInteractivePonytail`, a raiz ficou vazia e `sub/AGENTS.md` manteve o corpo completo. O laço trata somente dois arquivos na raiz (`src/services/ponytail.ts:56`). | Detectar arquivos de instrução adicionais relevantes e esvaziar/restaurar apenas blocos Rods. Não varrer dependências nem tocar texto fora dos delimitadores. |
| Telemetria perdida na restauração | Uma falha CLI com 123 tokens de entrada e 7 de saída, seguida de remoção dos delimitadores, terminou como `Error` genérico, sem `AgentExecutionError.result`. `recordFailure` registraria os contadores como indisponíveis (`src/services/ponytail.ts:78`, `src/commands/flow.ts:141`). | Preservar o resultado do agente independentemente do resultado da restauração; relatar os dois erros e manter a worktree. Isso melhora observabilidade, não reduz consumo diretamente. |

Há ainda riscos identificados por inspeção, sem alegação de ocorrência nos runs:

- O modo interativo permanente não contém o aviso de conteúdo já incorporado usado pelo flow. Com o plugin instalado e a descoberta automática ativa, o agente pode carregar a mesma skill novamente. Acrescentar deduplicação no bloco permanente, preservando invocação explícita de outra skill.
- Esvaziar um bloco versionado torna `AGENTS.md`/`CLAUDE.md` temporariamente modificados durante a chamada. Um `git diff` executado pelo agente pode mostrar esse ruído, embora a restauração o remova antes do gate e do patch. Tornar essa supressão explícita ao agente e validar que ela não altera o escopo da correção.
- `--ignore-user-config` ignora `config.toml`, conforme o help local da CLI; o runner não usa um `CODEX_HOME` independente nem registra hashes de instruções globais. Não há prova de que instruções globais afetaram estes runs. Em uma próxima comparação, verificar o contexto efetivamente carregado e registrar sua proveniência, sem copiar credenciais.
- No flow normal, os argumentos de isolamento do benchmark não são adicionados automaticamente. Hooks, plugins e instruções do host podem participar. Contexto carregado precisa ser observável antes de concluir que a injeção no prompt é a única fonte de Ponytail.

## Ajustes prioritários para reduzir desperdício preservando qualidade

1. **Corrigir o contrato do caso CLI e versionar o corpus.** Especificar objeto na API e serialização no caller, ou string na API; alinhar a aceitação à decisão. Manter os resultados v1 intactos. Antes de novas chamadas reais, validar offline cada fixture contra uma implementação de referência e contra a falha que deve detectar.
2. **Compartilhar evidência curta entre etapas.** Passar ao developer o comando de teste conhecido; ao reviewer, comando, status, duração, resumo limitado e identificação do estado testado. Incluir um resumo estruturado curto das alterações e verificações do developer, tratado como alegação a confirmar. O reviewer mantém investigação independente e só repete testes quando isso responde a uma lacuna concreta. O gate continua obrigatório.
3. **Impedir chamadas sem progresso e preservar aprendizado nas correções.** Acrescentar fingerprint e motivo de parada; encaminhar a causa completa e limitada do gate e evidência já obtida. Continuar com sessão nova, reaproveitando fatos relevantes em vez de todo o histórico.
4. **Limitar exploração por relevância.** Ajustar instruções de orquestração para pesquisar símbolos alterados, inspecionar callers alcançáveis e ler trechos necessários. Encerrar uma busca sem resultados quando ela comprova ausência, evitando repetir varreduras genéricas. Preservar verificações de contratos, segurança, validação e testes proporcionais; não reduzir o teto de 50 mil caracteres do diff indiscriminadamente. Manter a origem Ponytail fixada e versionar qualquer adaptação adicional.
5. **Fechar deduplicação e conflitos.** Cobrir blocos aninhados e fontes locais de hooks, registrar as fontes ativas e orientar o modo permanente a não recarregar o mesmo corpo. Não retirar a descoberta normal das skills.
6. **Instrumentar antes de prometer economia.** Persistir métricas compactas: bytes/hash do prompt, tokens por seção estimados, contagem e duração por tipo de ferramenta, volume de saída, estado do patch, motivo das correções e cache quando disponível. Preferir metadados a logs brutos que possam conter conteúdo sensível. A medição não exige novas chamadas de modelo.

`rods ponytail lite` altera somente o modo interativo. Ele reduz a projeção de 497 para 101 tokens por target (396 tokens a menos no texto fixo), mas **não muda o flow**, que continua usando o corpo completo. Desligar a projeção não remove os metadados das skills instaladas. Reduzir modelo ou esforço não foi testado como alternativa de qualidade equivalente e não é o primeiro ajuste indicado.

Depois dos ajustes, repetir a comparação com ordem alternada e mais de uma observação por par, mantendo falhas visíveis, modelos, limites e aceitação iguais. Preservar testes de contrato, callers, aliases, validação e telemetria parcial; avaliar correção e defeitos introduzidos, não apenas aprovação declarada pelo reviewer. Nenhuma economia percentual pode ser garantida com a amostra atual.

## Validação executada

| Ligação | Resultado |
| --- | --- |
| Typecheck, build e suíte completa | Passaram; 106/106 testes; `git diff --check` passou. |
| Fonte compartilhada → plugin → contador | Três corpos, atribuição e manifests verificados; contagem offline regenerada idêntica ao JSON publicado. |
| Descoberta nativa Codex e Claude | Os três nomes `rods-sdk:*` resolveram nos dois agentes, em homes temporários, sem enviar mensagem ao modelo. Isso valida descoberta e namespace, não mede uma execução da skill. |
| Tarball já instalado em projeto temporário | Smoke passou novamente: init, adapter opt-in, lite/full/off, flow simulado, report, ledger, prune e clean. Os módulos relevantes foram comparados por hash com o build auditado. |
| Flow e projeção na raiz | Teste integrado confirmou uma injeção por papel/iteração, restauração, preservação de texto e coleta separada do ledger. A função também restaura quando a ação falha normalmente. |
| Gate, JSON, severidade e diff | Testes passaram: gate evita reviewer na falha, schema e severidade reconciliados, patches inteiros e teto de 50 mil caracteres. |
| Relatórios, migração, ledger e limpeza | Testes passaram: null distinto de zero, totais/subtotais sem dupla soma, histórico antigo preservado, ignores e deduplicação, prévias e recuperação binária/arquivos novos. |
| Caminho local-first | Testes existentes de roteamento, isolamento, budgets e falhas passaram; nenhuma mudança no gate, credenciais ou publicação. |
| Casos adicionais de integração | Quatro lacunas reproduzidas acima. A suíte verde não cobre esses casos. |

Conclusão da auditoria: a integração principal funciona, mas ainda há lacunas de contexto, deduplicação, conflito e observabilidade. O aumento foi localizado principalmente na revisão e na entrada dos modelos; sua atribuição causal exata exige instrumentação que os runs originais não guardaram.
