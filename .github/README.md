# DiskDuda — aplicativo completo

Este é o aplicativo do DiskDuda, pronto para subir no GitHub e gerar o APK pelo workflow incluído.

## O que o app faz

- Loja com busca, categorias, fotos, preços, promoções e estoque.
- Carrinho com quantidade, total, nome, e-mail e forma de pagamento: PIX, cartão ou dinheiro.
- Pedidos com status de pagamento separado do status de entrega: aguardando pagamento, aprovado, recusado, cancelado, expirado, reembolso solicitado e reembolsado.
- Área do administrador protegida por PIN para cadastrar, editar e excluir produtos e categorias, enviar foto da galeria ou usar URL, alterar preço, promoção, estoque e ativar ou desativar produto.
- Pedidos no admin com número, cliente, itens, total, forma de pagamento, identificação da transação, situação, data e horário, além de alteração do status de entrega.
- Financeiro com vendas do dia e do mês, PIX, cartão, dinheiro, aguardando pagamento, cancelados, histórico de transações, filtro por período e compartilhamento em CSV.
- Modo local para testar e usar neste aparelho, salvando os dados no próprio celular.
- Modo API para sincronizar aplicativo e site pelo mesmo backend. Nesse modo, o cliente envia só produto e quantidade, o total é calculado no backend, o checkout do Mercado Pago é aberto e o pedido só vira aprovado depois do webhook validado confirmar o pagamento. A tela do app nunca marca PIX ou cartão como pago.

## Gerar o APK no GitHub

1. Descompacte `diskduda-app.zip`.
2. Crie um repositório no GitHub e envie o conteúdo da pasta `diskduda-app` para a raiz do repositório. O arquivo `App.js` e a pasta `.github` precisam ficar na raiz.
3. Faça push para a branch `main`, ou abra a aba Actions, escolha Build APK e clique em Run workflow.
4. Quando terminar, baixe o artefato `diskduda-apk` e instale o APK no Android.

## Testar no computador

Rode `npm install` e depois `npx expo start`.

## Acesso do administrador

PIN inicial: `1234`. Entre em Admin ou Financeiro e troque o PIN em Configuração.

## Ligar no backend e no Mercado Pago

Na pasta `backend` vão o backend atualizado e o `schema.sql`. Hospede o backend em HTTPS com PostgreSQL, configure as variáveis do Mercado Pago somente no servidor, cadastre o webhook do Mercado Pago apontando para o backend e teste com usuários de teste antes de vender de verdade.

Depois, no aplicativo, entre em Admin, Configuração, escolha o modo API, informe a URL do backend e o token de administrador e toque em Sincronizar agora. Faça o mesmo no site administrativo para os dois usarem a mesma base.

Nunca coloque token do Mercado Pago, senha do banco ou chave de assinatura do Android dentro do aplicativo ou do repositório. Para publicar na Play Store, configure uma chave de assinatura própria nos secrets do GitHub e gere um AAB de release.
