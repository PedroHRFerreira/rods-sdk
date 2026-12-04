# RODS Flow Desktop

O primeiro lançamento abre um projeto Git em uma janela desktop. O usuário cadastra tarefas e reordena as pendentes no app. Os cartões do fluxo pronto são móveis e suas posições ficam salvas.

Cada tarefa passa por implementação, validação configurada e revisão. Testes reprovados ou ajustes pedidos pela revisão retornam à implementação com o motivo registrado. A próxima tarefa começa após o patch aprovado ser aplicado ou quando a execução aprovada não produz alterações. O limite de iterações e erros de promoção pausam a fila.

A fila, as tentativas e a etapa seguinte ficam salvas localmente. Pausar ou fechar a janela aguarda a etapa atual chegar a um ponto de salvamento. Ao abrir de novo, Retomar começa pela etapa salva. O desktop chama o workflow existente e mantém a execução na worktree do RODS.

A demo de aceite executa duas tarefas e mostra uma reprovação na validação, uma devolução da revisão e a passagem automática para a próxima tarefa. A retomada também deve preservar a fila e o histórico ao fechar a janela. A importação Markdown e a edição de agentes e conexões ficam para uma atualização posterior.
