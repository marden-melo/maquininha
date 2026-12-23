# Como contribuir

Obrigado por ajudar. Issues e pull requests podem ser em português ou inglês. O código, os commits e os comentários ficam em inglês; o que aparece para quem usa fica em português.

## Escolha algo

- As [boas para começar](https://github.com/marden-melo/maquininha/labels/good%20first%20issue) dizem em qual arquivo mexer. Deixe um comentário para duas pessoas não fazerem a mesma coisa.
- O serviço real responde de outro jeito? Isso vale muito: abra uma issue com o link da documentação ou a resposta de verdade, sem chaves e sem dados de clientes.
- Correção pequena pode ir direto no pull request. Para algo novo, abra uma issue antes.

## Prepare

Você precisa do Node.js 22.18 ou mais novo e do [pnpm](https://pnpm.io/pt/installation).

```sh
git clone https://github.com/SEU-NOME/maquininha
cd maquininha
pnpm install
pnpm run check
```

O `pnpm run check` confere os tipos, o estilo e os testes, igual ao GitHub. O Node roda os arquivos TypeScript direto, então não precisa compilar nada enquanto trabalha:

```sh
node src/cli.ts
```

## Onde fica cada coisa

| Arquivo              | O que faz                                                    |
| -------------------- | ------------------------------------------------------------ |
| `src/simulator.ts`   | Guarda as cobranças, envia os avisos e tenta de novo         |
| `src/mercadopago.ts` | As rotas de pagamento do Mercado Pago                        |
| `src/checkout.ts`    | O Checkout Pro                                               |
| `src/asaas.ts`       | As rotas do Asaas                                            |
| `src/automatic.ts`   | O Pix Automático do Asaas                                    |
| `src/server.ts`      | O servidor, o painel e a proteção contra outros sites        |
| `src/register.ts`    | Desvia as chamadas do seu sistema para a maquininha          |
| `src/check.ts`       | A prova do webhook                                           |
| `src/cli.ts`         | A linha de comando                                           |
| `panel/`             | O painel e a página de pagamento, sem framework nem compilar |

## Pull requests

- Uma mudança por pull request.
- Corrigiu um erro? Inclua um teste que falha sem a sua correção.
- Rota nova? Siga a documentação oficial, coloque o link no pull request e teste com a biblioteca oficial quando ela existir.
- O pacote tem uma única dependência, a que desenha o QR Code. Queremos que continue assim.

Você vai ter resposta, mesmo que seja um não. Se passar uma semana em silêncio, comente no pull request.
