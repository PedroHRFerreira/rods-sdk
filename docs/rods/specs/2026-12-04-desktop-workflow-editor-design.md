# Editor visual do RODS Flow Desktop

## Execução

O quadro executa um cartão por vez. Uma tarefa usa uma cópia do grafo em vigor no momento em que começa. Cada cartão tem um tipo de ação, instruções e, quando aplicável, um agente configurado no projeto. As conexões escolhem o próximo cartão pela saída. Uma falha de validação ou reprovação de revisão retorna à implementação. Um limite de correções encerra ciclos persistentes. A aplicação exige revisão aprovada.

O editor permite adicionar, mover, configurar e remover cartões, escolher o início e desenhar conexões entre saídas e entradas. Rascunhos incompletos podem ser salvos. A execução valida o grafo e aponta conexões obrigatórias ausentes. A fila avança após a tarefa ser aprovada e aplicada. A pausa guarda o próximo cartão e o histórico da tarefa.

## Projetos

O app abre qualquer pasta selecionada. As skills e regras iniciais reutilizam o scaffold do RODS e respeitam arquivos existentes. Índice, logs, conversas, checkpoints e cópias isoladas ficam na área de dados do app ou na área local do Context Engine. A execução trabalha em uma cópia privada da pasta e verifica se os arquivos de origem mudaram antes de aplicar a entrega. Pastas sem Git continuam utilizáveis sem metadados Git na origem.

A lateral reúne skills, arquivos do índice e chats do projeto. Cada chat organiza suas próprias tarefas e resultados. O executável `rods desktop` abre a janela a partir de qualquer diretório. Um controle da janela alterna tela cheia.

## Validação

Primeiro, testar o grafo condicional, a segurança da aplicação em pastas Git e sem Git, a migração e persistência e a abertura pelo CLI. Em seguida, exercitar o app com duas tarefas, reprovação, correção, retomada e resultado aplicado.

Depois que os testes locais passarem, cadastrar um projeto de teste dedicado no desktop, criar a landing page futurista com agentes autenticados, validar o build e a interface, conferir os arquivos versionados e publicar o código em um novo repositório GitHub. Fazer o deploy da landing page na Vercel e confirmar a resposta da URL de produção.
