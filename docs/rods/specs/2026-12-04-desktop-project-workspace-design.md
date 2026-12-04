# Área de trabalho do RODS Desktop

O quadro continua sendo a fonte do fluxo sequencial de cada projeto. Cartões de agente podem receber lembretes, texto de contexto e skills escolhidas pelo usuário. A biblioteca lista as skills do repositório nas pastas já usadas pelo RODS e por outras ferramentas, além das skills pessoais em um grupo próprio. O desktop respeita os arquivos existentes. A geração de regras e o índice executam os serviços do SDK em uma pasta do projeto selecionada.

Os projetos podem guardar abas de referência para sites HTTPS ou servidor local loopback. As abas usam sessões isoladas por projeto sem acesso ao Node ou às APIs do desktop. A aceitação usa Jira, Figma e a plataforma como exemplos de destinos. A aba pode ser aberta no navegador padrão quando a autenticação ou outra operação exigir esse ambiente. Um site aberto só contribui com contexto se o usuário o anexar explicitamente.

Os cartões e conexões mostram o percurso real a partir dos checkpoints e das saídas registradas. A interface respeita redução de movimento e mantém o histórico de cada tarefa.

A sequência de release começa com testes unitários e um teste do desktop que reutiliza skills existentes e percorre uma devolução. A versão inclui as alterações atuais do SDK na linha principal, passa por teste de empacotamento e é publicada no GitHub e no npm. O SDK instalado neste computador é atualizado e testado. O site recebe link para o ZIP oficial da versão no GitHub, instruções de execução e verificação do download em produção.
