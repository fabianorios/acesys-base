# Portal de consultas Acesys — piloto

Aplicação independente para empresas clientes consultarem os cadastros do próprio Acesys. Não utiliza o agente nem o playground interno. Todos os fornecedores de consultas deste piloto são **simulados**; o portal não faz chamadas a fornecedores externos.

## Demonstração

Requer Node.js 22.13 ou superior.

```bash
cd portal-consultas
npm ci
npm run demo
```

Abra `http://127.0.0.1:3200`. A tela de login oferece contas fictícias:

| E-mail | Empresa | Perfil |
| --- | --- | --- |
| `alfa@demo.local` | Distribuidora Alfa, pré-paga com R$ 200,00 fictícios | Completo |
| `beta@demo.local` | Comércio Beta, pós-pago | Completo |
| `cadastral@demo.local` | Distribuidora Alfa | Somente cadastro, sem crédito e sem referências bancárias |

A senha de todas é `Demo@2026`. O modo demo escuta somente no endereço local.

- Alfa, cadastro `1532`: o mesmo CNPJ aparece como cliente e fornecedor.
- Alfa, `1533`: CPF.
- Alfa, `1534`: CNPJ alfanumérico; protestos consultados separadamente.
- Alfa, `1535`: falha simulada no Sintegra, com liberação do valor desse bloco.
- Beta, `1532`: outro cadastro, pertencente à outra empresa.

Em **Saldo e faturamento**, a demonstração permite simular o recebimento de alterações de preço, suspensão e pagamentos do ERP AHR.

Os dados ficam em `data/demo.sqlite`. Para recomeçar, pare o servidor e remova os arquivos `data/demo.sqlite*`.

## Conectar ao Firebird

Copie `config/portal.example.json` para `config/portal.json` e ajuste os nomes das tabelas e colunas. **Os nomes do exemplo são ilustrativos**, pois o esquema real do Acesys ainda não foi levantado.

Cada empresa tem sua própria conexão e seu próprio vínculo com `clients.id` do ERP AHR. A conexão deve usar um usuário Firebird dedicado, com permissão somente `SELECT`. O portal recusa `SYSDBA`, executa apenas `SELECT` com parâmetros e usa transações somente leitura, encerradas com rollback.

O mapeamento exige:

- `identidade`: tabela com uma única linha que identifica a instalação. Se o valor for diferente do esperado, nenhuma informação é retornada. Quando o Acesys não tiver essa informação, crie uma view dedicada ou outra estrutura aprovada pelo responsável pelo banco.
- `fontes`: uma ou mais tabelas ou views de clientes e fornecedores.
- `campos`: correspondência entre os campos do portal e as colunas do Acesys. `numero`, `documento` e `nome` são obrigatórios.
- `filtros`: filtros opcionais de empresa ou filial, aplicados a cada fonte.

Opções de cada fonte:

- `formato_documento`: `normalizado` (padrão), `formatado` ou `ambos`. A busca compara valores exatos, preservando o uso de índices.
- `documento_busca`: coluna alternativa para pesquisar o documento, caso exista uma coluna normalizada separada.
- `numero_tipo`: `texto` (padrão) ou `inteiro`.
- Referências comerciais e bancárias podem vir de uma coluna em `campos` ou de uma tabela relacionada, conforme o exemplo de fornecedores.

A combinação de fonte, número e filial deve identificar um único cadastro. A busca retorna até 20 cadastros. Cada leitura tem limite de 5 segundos e cada empresa admite até 2 leituras simultâneas.

Defina as credenciais no ambiente, sem gravá-las no JSON:

```bash
export PORTAL_CONFIG=./config/portal.json
export PORTAL_FB_EXEMPLO_USER='portal_ro'
export PORTAL_FB_EXEMPLO_PASSWORD='...'   # fornecer pelo ambiente seguro
export PORTAL_ERP_SECRET='...'            # segredo aleatório com pelo menos 32 caracteres

PORTAL_USER_PASSWORD='...' npm run criar-usuario -- usuario@empresa.example empresa-exemplo completo
npm start
```

O perfil pode ser `completo` ou `cadastral`. Uma empresa nova permanece bloqueada para consultas até receber sua primeira configuração do ERP AHR.

| Variável | Padrão | Uso |
| --- | --- | --- |
| `PORTAL_HOST` | `127.0.0.1` | Endereço de escuta |
| `PORTAL_PORT` | `3200` | Porta |
| `PORTAL_DB` | `data/portal.sqlite` ou `data/demo.sqlite` | Banco SQLite do portal |
| `PORTAL_CONFIG` | — | Arquivo JSON das empresas |
| `PORTAL_ERP_SECRET` | — | Segredo compartilhado com o ERP AHR |
| `PORTAL_SECURE_COOKIES` | `false` | Use `true` atrás de HTTPS |

Execute um único processo por banco SQLite. O piloto usa SQLite para simplificar a execução; a arquitetura proposta prevê PostgreSQL para produção.

## Receber configuração do ERP AHR

`POST /api/v1/interno/erp/eventos`

Cabeçalhos:

- `Content-Type: application/json`
- `X-Integracao-Timestamp`: data ISO 8601 com fuso horário. A diferença máxima aceita é de 5 minutos.
- `X-Integracao-Assinatura`: HMAC-SHA256 hexadecimal de `timestamp + "." + corpo bruto`, usando `PORTAL_ERP_SECRET`.

Exemplo de corpo: [`config/evento-erp.example.json`](config/evento-erp.example.json).

Para enviar um evento assinado:

```bash
PORTAL_ERP_SECRET='...' node scripts/enviar-evento-erp.mjs config/evento-erp.example.json
```

O portal identifica a empresa pelo `erp_cliente_id` previamente vinculado. Eventos repetidos não são aplicados novamente. Somente versões mais recentes são aceitas, e versões com vigência futura entram em vigor na data informada. Se uma condição mudar antes da confirmação de um orçamento, o usuário precisa gerar outro orçamento.

A lista `produtos` contém apenas as consultas liberadas. Cada produto aceita `preco_centavos` e, opcionalmente, `limite_mensal_centavos`. `limite_mensal_centavos: null` na configuração significa ausência de limite mensal.

Campos de `faturamento`:

- `modalidade`: `pre_pago` ou `pos_pago`.
- `meio`: `pix` ou `boleto`.
- `limite_credito_centavos`: obrigatório no pós-pago.
- Opcionais: `dia_fechamento`, `dia_vencimento`, `contato_cobranca`, `emissao` (`automatica` ou `aprovacao`) e `centro_custo`.

O mesmo endpoint recebe pagamentos confirmados pelo ERP:

```json
{
  "evento_id": "evt_erp_002",
  "tipo": "pagamento.confirmado",
  "erp_cliente_id": "0b8e6c1a-3f4d-4a2b-8c7d-9e0f1a2b3c4d",
  "pagamento_id": "pag_001",
  "valor_pago_centavos": 20000,
  "modalidade": "pre_pago"
}
```

No pré-pago, o pagamento credita o saldo. No pós-pago, reduz o consumo em aberto. Cada `pagamento_id` é registrado uma única vez por empresa.

## Testes

```bash
npm test
```

Os testes do Firebird usam um driver simulado. Para executar também o teste com um servidor Firebird local preparado com as tabelas descritas em `test/firebird.test.mjs`, defina `PORTAL_TEST_FIREBIRD=1`.

## Pendências para produção

- Mapear e validar o esquema real de uma instalação do Acesys e configurar os túneis dedicados.
- Criar no ERP AHR a aba do cadastro do cliente e o envio dos eventos.
- Contratar e integrar fornecedores reais, com autorização para exibição e armazenamento dos dados.
- Implementar emissão de cobranças, fechamento pós-pago, NFS-e, franquias, mensalidades e conciliação.
- Adicionar MFA, convites de usuários, criptografia dos dados armazenados, retenção e migração para PostgreSQL.
