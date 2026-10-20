# Ponytail: ajustes de eficiência na versão 0.2.4

Esta entrega implementa os ajustes da [auditoria original](ponytail-audit.md). Ponytail continua opt-in. Os corpos compactos MIT da versão 5.3.2 e o limite de 50 mil caracteres do diff foram preservados; a orquestração Rods passa à versão 2.

## Integrações corrigidas

| Lacuna | Comportamento implementado | Verificação |
| --- | --- | --- |
| Redescoberta de testes | Developer recebe o comando; reviewer e correções recebem comando, resultado, duração, saída limitada e hash do estado testado. As alegações do developer são limitadas e explicitamente não confiáveis. | Teste integrado inspeciona o prompt efetivamente entregue. |
| Exploração repetida | Orientação para símbolos alterados e callers alcançáveis, buscas direcionadas e verificações de lacunas concretas. Mantém revisão independente, contratos, segurança e testes proporcionais. | Testes de prompts e aceitação externa dos flows reais. |
| Correção sem progresso | Mesmo patch completo, configuração e falha em duas tentativas consecutivas encerram o run como `stalled`, com motivo e patch recuperável. Um patch diferente conserva o orçamento de iterações. | Fixtures com falha constante e com patch evolutivo. |
| Diagnóstico cortado | Findings conservam severidade, arquivo e mensagem limitada com início e fim, em vez de apenas 80 caracteres. | Erro longo com causa relevante no final. |
| Aprovação de estado alterado | Gate que muda o conteúdo invalida a evidência; reviewer que modifica o estado testado provoca falha e preservação do patch. | Testes de mutação, telemetria paga preservada e ausência de promoção. |
| Projeções duplicadas | Supressão/restauração inclui instruções aninhadas, `AGENTS.override.md` e `CLAUDE.md`; ignora dependências/builds, recusa links de arquivo e preserva edições externas aos blocos. | Sucesso, falha, alteração fora do bloco, symlink e destruição dos delimitadores. |
| Ruído de supressão | Prompt explica que os blocos vazios são manutenção temporária do Rods. A restauração antecede gate, diff e patch. | Testes integrados com projeção permanente ativa. |
| Recarregamento interativo | Blocos permanentes informam que as regras já estão incorporadas. Review/debt continuam disponíveis quando pertinentes ou solicitadas. | Contagem offline do texto realmente distribuído e transições idempotentes. |
| Conflitos incompletos | Lê hooks locais Claude, JSON/TOML Codex, perfis, overrides e hooks de plugins explicitamente habilitados. Configuração de instalação isolada não ativa conflito. | Fixtures de ativação/desativação e doctor interativo versus preflight do flow. |
| Uso perdido em erro | Falhas de restauração carregam o resultado original do agente e ambos os erros. | Resultado pago de chamada bem-sucedida ou malsucedida preservado. |
| Falta de diagnóstico | Relatórios guardam bytes/hash do prompt e seções, estimativas identificadas, cache e métricas agregadas de ferramentas quando disponíveis. | Migração idempotente; dados antigos `null`; sem logs brutos de ferramentas. |

O snapshot de contexto identifica arquivos candidatos por hash; não demonstra quais foram carregados nem captura o prompt privado do host. O preflight cobre as fontes locais descritas no README, sem alegar inspeção de toda política remota ou gerenciada. Não altera configurações externas.

## Protocolo de comparação

Corpus v2 com seis casos e referências corretas verificadas offline, incluindo regressões que devem falhar. O contrato CLI agora exige identidade do objeto na API e serialização pelo caller. O [corpus v1](../../benchmarks/flow-cases-v1.mjs) e seus resultados permanecem intactos.

Foram autorizados 24 flows: duas rodadas com ordem invertida por caso, Codex nos dois papéis, `gpt-6.1-sol`, esforço `high`, até três iterações e timeout de cinco minutos por chamada. Cada flow usa fixture, banco e `CODEX_HOME` próprios. Plugins, hooks, descoberta de skills do host e projeções permanentes ficam desativados nos dois grupos. Os arquivos executáveis do SDK são congelados antes da primeira chamada de cada rodada; as dependências compartilhadas permanecem estáveis durante as execuções.

A primeira chamada da rodada 2 atingiu o timeout, sem contadores oficiais. A evidência é preservada como falha, com consumo indisponível. A retomada não repete chamadas registradas: executa somente os casos faltantes. Há teste offline que recusa mudança de configuração e preserva até resultados fracassados. As rodadas passam a executar sequencialmente após essa interrupção.

Resultados brutos: [rodada 1](flow-results-v2.json) e [rodada 2](flow-results-v2-round-2.json). A análise agregada compara somente pares com telemetria completa; falhas ficam visíveis e ausências não são zero. Sem tarifas fornecidas, custo em USD fica indisponível. Entrada em cache faz parte do total de entrada, sem soma adicional ou inferência de faturamento.

## Resultado das 24 execuções

Foram aprovados **23 de 24 flows**, todos em uma iteração e com aceitação independente passando. O restante foi o timeout de paginação/Ponytail na rodada 2, sem alteração de implementação e sem contadores oficiais. Não foi repetido. Os 23 patches concluídos foram inspecionados: contratos, validações e aliases foram preservados, sem alteração dos testes externos ou bypass de aceitação. Esse resultado valida o corpus observado, não equivalência universal de qualidade.

Há **11 pares completos**, com 22 etapas LLM por grupo e cobertura de tokens de 100% nesses pares. Considerando todos os runs, a cobertura é 24/24 etapas no controle e 22/23 no Ponytail; o total Ponytail de todos os runs é indisponível, e seu subtotal conhecido não substitui esse total. A [agregação reproduzível](analysis-v2.json) inclui hashes dos arquivos de origem.

| Etapa, nos pares completos | Controle | Ponytail | Diferença | Variação |
| --- | ---: | ---: | ---: | ---: |
| Desenvolvimento | 972.298 | 1.142.776 | +170.478 | +17,5% |
| Revisão | 891.224 | 902.229 | +11.005 | +1,2% |
| Correção | 0 | 0 | 0 | não necessária |
| **Total** | **1.863.522** | **2.045.005** | **+181.483** | **+9,7%** |

Na rodada 1, os seis pares completos tiveram aumento de 6,7%; na rodada 2, os cinco pares comparáveis tiveram aumento de 13,3%. A ordem invertida não eliminou a variação entre observações. O aumento histórico de 19,9% fica preservado como referência contextual; o SDK e o corpus distintos impedem atribuir causalmente a diferença aos ajustes desta entrega.

| Caso, soma dos pares completos | Pares | Controle | Ponytail |
| --- | ---: | ---: | ---: |
| Paginação | 1 | 187.563 | 191.360 |
| Validação de caminhos | 2 | 325.536 | 331.463 |
| Telemetria parcial | 2 | 341.140 | 430.773 |
| CLI texto/JSON | 2 | 357.582 | 385.921 |
| Contrato entre callers | 2 | 317.209 | 343.997 |
| Refatoração de aliases | 2 | 334.492 | 361.491 |

A revisão deixou de concentrar o saldo adicional nesta amostra: o desenvolvimento responde por 93,9% dele. As chamadas de comandos foram semelhantes, 142 no controle e 140 no Ponytail. Portanto, contar ferramentas sozinho não explica os tokens. O volume agregado de saída das ferramentas foi 95.991 versus 521.770 bytes; um desenvolvimento de telemetria parcial na rodada 2 concentra 414.586 bytes. Os diagnósticos não guardam o conteúdo bruto nem os argumentos desses comandos, então não permitem identificar a causa precisa desse volume ou sua parcela exata no prompt faturado. O outlier foi mantido na comparação principal.

Entrada total: 1.835.995 versus 2.018.072; saída: 27.527 versus 26.933. Entrada em cache: 1.490.304 versus 1.688.832. A diferença entrada menos cache é 345.691 versus 329.240; essa separação é descritiva e **não é uma estimativa de cobrança**. A duração somada das etapas LLM foi 807,0 versus 850,4 segundos (+5,4%); a interrupção de cinco minutos fica fora dessa comparação pareada, mas permanece no histórico completo.

Os ajustes eliminaram desperdícios reproduzíveis, como insistir sem progresso e redescobrir evidência já disponível. O caso CLI passou nos quatro runs do corpus corrigido. **Esta medição ainda não demonstra economia do adapter frente ao controle.** Mantemos Ponytail opt-in e não alteramos o corpo completo, o modelo ou o esforço para obter um percentual menor. Uma investigação futura pode detalhar leituras volumosas com consentimento para traces apropriados; não acrescentamos hooks ou persistência de saídas sensíveis nesta entrega.

## Custo fixo e limites

A [contagem offline atual](context-cost-v2.json) usa js-tiktoken 1.0.21 / `o200k_base`. Os corpos carregados continuam em 529 / 233 / 219 tokens, e a injeção Ponytail por chamada permanece 510 em develop/patch e 214 em review. O aviso de deduplicação acrescenta 34 tokens à projeção permanente: `off` / `lite` / `full` ficam em 0 / 135 / 531, por target. Os metadados das skills são contabilizados separadamente. Isso mede texto reproduzível, não o tokenizer do Claude ou a cobrança real.

O objetivo é eliminar repetição desnecessária preservando verificações. O aviso e a evidência acrescentam texto local; sua presença não garante que todo agente fará menos chamadas de ferramentas. Não se reduziu modelo, esforço, corpo completo do flow, gate de severidade ou isolamento entre developer e reviewer. `lite` continua alterando somente o modo interativo.

Esta amostra é exploratória: duas observações não estabelecem significância estatística nem equivalência geral de qualidade. O SDK, a fixture CLI e o isolamento diferem da execução histórica de +19,9%; a comparação histórica não isola causalmente o efeito dos ajustes.

## Verificação da release

Os dois snapshots executaram o mesmo código congelado. A [verificação de runtime](runtime-verification-v2.json) registra seus hashes e as diferenças finais: compatibilidade de flags/perfis/plugins no preflight e recusa de symlinks aninhados na supressão. Esses caminhos adicionais não estavam ativos nas fixtures. Os prompts e o loop de flow medidos são idênticos aos finais. As dependências ficaram estáveis durante os 24 flows; somente depois foram atualizados o SDK MCP para 1.32.1 e dependências transitivas com correções compatíveis. O caminho MCP stdio é verificado separadamente no smoke do pacote.

Validação final em Node 24.14.1:

| Verificação | Resultado |
| --- | --- |
| Typecheck e build | Passaram. |
| Suíte completa | 144/144 testes, incluindo gate que modifica o estado, revisão mutante, restauração, conflitos, migração, ledger, limpeza e gate local-only. |
| Descoberta nativa | As três skills Ponytail qualificadas resolveram em Codex e Claude, sem chamada de modelo; as duas skills RODS existentes foram preservadas. |
| Contagem offline | Textos/hashes reproduzidos sem rede ou agentes. |
| Tarball instalado | Smoke passou para init, opt-in, lite/full/off, flow simulado, report, ledger, prune e clean. |
| MCP instalado | Handshake, ingest, search e read passaram por stdio, com as dependências resolvidas pelo npm. |
| Conteúdo instalado | 232 arquivos de dist/plugin, README e package.json idênticos ao build final. |
| Artefato validado | `pedrohrferreira-rods-sdk-0.2.4.tgz`, 262 arquivos, SHA-1 `f68881231e8feff537e1a827fcba0c93007c0bfc`. |

O benchmark fez 47 invocações de CLI de agente dentro dos 24 flows autorizados; 46 forneceram uso completo. As demais validações usaram ferramentas locais ou agentes simulados, sem acrescentar chamadas de modelo.

O `npm audit --omit=dev` final ainda retorna código 1 por três entradas `high` da mesma cadeia `fast-glob → micromatch → braces`: [GHSA-vfj7-8cjw-p6xm](https://github.com/advisories/GHSA-vfj7-8cjw-p6xm), sem correção disponível segundo o registro npm nesta validação. A limitação ao processar padrões profundamente aninhados permanece conhecida; esta release não a declara corrigida. Os alertas anteriores de SDK MCP, fast-uri, ip-address e proxy-addr foram removidos por atualização compatível, sem `--force`.

## Reproduzir

```bash
npm run build
npm run validate:benchmark
npm run benchmark:flow -- --model gpt-6.1-sol --effort high --round 1 --output /tmp/flow-round-1.json
npm run benchmark:flow -- --model gpt-6.1-sol --effort high --round 2 --output /tmp/flow-round-2.json
node scripts/analyze-flow-benchmark.mjs --output /tmp/flow-analysis.json /tmp/flow-round-1.json /tmp/flow-round-2.json
```

Os dois comandos de flow fazem chamadas reais de modelo. Para retomar uma interrupção sem repetir runs registrados, use o mesmo comando com `--resume`; ele exige o snapshot original e a mesma configuração. O contador de contexto, a validação do corpus e o agregador não usam modelos. O runner recusa sobrescrever evidência existente sem essa retomada explícita.
