# Ajustes da auditoria Ponytail

Escopo autorizado pelo pedido de implementar os ajustes da auditoria, validar, subir o commit e publicar a próxima versão.

- Manter Ponytail opt-in, texto base v5.3.2 e commit de origem, revisão independente, gate de severidade e diff de 50 mil caracteres. Versionar somente a orquestração adicional como v2.
- Compartilhar comando e evidência limitada do gate, estado testado e alegações curtas do developer. Alegações continuam sem autoridade sobre a revisão. Preservar mensagens de falha úteis nas correções.
- Encerrar como `stalled` quando patch completo, configuração do teste e falha se repetirem após correção. Nunca promover esse resultado. Preservar patches novos/binários e worktree.
- Recusar aprovação se testes ou reviewer alterarem o estado não ignorado que deveria estar sendo validado.
- Esvaziar somente blocos Rods em instruções aninhadas; restaurar antes de testes/diff e preservar alterações externas aos blocos. Uma falha de restauração conserva resultado e telemetria da CLI, inclusive quando ela retornou com sucesso.
- Acrescentar aviso de deduplicação ao modo permanente, sem retirar descoberta ou outras skills. Explicar ao flow os diffs temporários da supressão.
- Ler hooks JSON e TOML, settings locais Claude, perfis/overrides CLI e hooks de plugins habilitados. Instalação isolada não significa ativação. Parser TOML `smol-toml` fixado, sem interpretar TOML com regex nem executar configurações externas.
- Persistir metadados compactos por etapa em coluna nullable compatível com histórico: hashes/bytes/estimativa de prompt, seções, cache, categorias de ferramentas, duração e volume observado. Nunca somar cache novamente nem gravar comandos ou saídas brutas como traces.
- Registrar hashes de possíveis fontes de contexto, com cobertura explicitamente limitada a arquivos candidatos; prompts privados dos agentes e política gerenciada remota não são inferidos desses hashes.
- Preservar corpus e dados v1. Corrigir CLI v2 para objeto na API e serialização no caller; testar referências e regressões offline antes de qualquer chamada de modelo.
- Executar duas rodadas de 12 flows, com ordem invertida, mesmo modelo/esforço e testes independentes, em homes Codex isolados com link para autenticação existente. Sem cópia de credenciais. A segunda rodada foi autorizada explicitamente pelo usuário após o bloqueio inicial da revisão automática por custo adicional. Resultado exploratório, sem promessa de qualidade ou economia universal.

Aceitação: regressões de evidência, estagnação versus progresso, instruções aninhadas, falhas de restauração, conflitos ativos/desativados, privacidade de diagnóstico, migração e recusa de revisão mutante; typecheck, build, suíte completa, descoberta nativa, contador offline e smoke do tarball; publicação do artefato validado e verificação de integridade no npm.
