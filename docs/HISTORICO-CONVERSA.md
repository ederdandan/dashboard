# Histórico da conversa: GoatCounter Hub

Registro da conversa que levou às versões 2.0.0 a 2.6.0 do painel, em 27/11/2026. Cada seção traz o pedido, o que foi analisado ou testado e o que foi decidido.

> Nenhuma chave da API foi registrada aqui. Durante os testes, a chave ficou num arquivo local (`C:\Users\ederd\.gc_token`) e nunca apareceu na conversa. Apague esse arquivo quando não precisar mais dele, e apague a chave no GoatCounter se ela foi criada só para os testes.

---

## 1. Análise do `index.html` original

**Pedido:** analisar o arquivo `index.html`.

O arquivo original tinha 2.538 linhas: HTML, CSS e JS num arquivo só, sem dependências. Era um painel com tela de login, modo demonstração com dados simulados, um modo "API real" e uma tentativa de PWA.

### Problemas de segurança encontrados
1. **XSS armazenado.** `item.path`, `item.title`, `p.name` e os nomes de dispositivos e sistemas vindos da API entravam no `innerHTML` sem escape. Qualquer visitante pode mandar ao GoatCounter um hit com um caminho malicioso, por exemplo `<img src=x onerror=...>`, e esse código rodaria no painel com acesso ao token. Um JSON importado tinha o mesmo risco.
2. **O token da API ficava em texto puro no `localStorage`.** Somado ao item 1, o token podia ser roubado.
3. **O login era só decorativo.** Usuário e senha estavam fixos no código e apareciam na tela (`admin` / `Senha1`). Os dados carregavam antes do login, e bastava gravar `{"authenticated":true}` no storage para entrar.

### Bugs encontrados
4. **Dados de outro período no modo API.** Ao trocar de 30 para 7 dias sem cache válido, o painel não buscava nada novo e continuava mostrando os 30 dias.
5. **O PWA não funcionava.** O service worker era registrado a partir de uma URL `blob:`, que os navegadores recusam. O erro era engolido. O manifest em `blob:` com `start_url: "."` também era inválido, e mesmo assim o rodapé dizia "offline pronto".
6. **Números inventados no modo API:**
   - período anterior = total × 0,9, então a variação era sempre +11,1%;
   - referrers fixos, sem vir da API;
   - visitantes únicos = total × 0,42 quando o campo não vinha.
7. **Paginação ignorada.** A chamada usava `limit=100` e descartava `more`, o que deixava o ranking incompleto.
8. **A opção "Múltiplos sites" não fazia o que dizia.** Ela nunca chamava `/api/v0/sites`.
9. **A variação ignorava o filtro de projeto.**
10. **Problemas menores:**
    - a busca redesenhava o painel inteiro a cada tecla;
    - o tema piscava ao carregar;
    - a legenda do mapa de calor tinha uma cor diferente da usada nas células;
    - o destaque das células sumia no tema claro.

---

## 2. Como colocar vários apps no painel

**Pedido:** o usuário tem uma conta no GoatCounter com vários sites e quer todos no painel.

Opções levantadas:

| Opção | Como funciona | A favor | Contra |
|---|---|---|---|
| **A. Navegador chama a API** | o painel lista os sites e busca os dados de cada um | tempo real, sem infraestrutura | depende de CORS; o token fica no navegador |
| **B. Snapshot via GitHub Actions** | um cron com o token em `secrets` gera um `data.json` | token protegido, sem CORS, abre na hora | dados atrasados; ficam públicos se o repositório for público |
| **C. Proxy serverless** (Cloudflare Worker) | o Worker guarda o token e repassa as chamadas | quase tempo real, token protegido | mais uma peça para manter e proteger |
| **D. Um único site no GoatCounter** | todos os apps contam num site, com prefixo no caminho | uma chamada só | perde o histórico; exige mudar todos os apps |

Na época, a recomendação foi a B, enquanto CORS e o alcance do token não estavam confirmados.

---

## 3. Levantamento dos projetos em `C:\Users\ederd\estudo\IAs\claudeIA`

**Pedido:** ver quais projetos já mandam dados ao GoatCounter e como incluí-los.

Projetos que já tinham GoatCounter nas cópias locais:

| Projeto | Código do site | Como conta |
|---|---|---|
| bibliacatolica | `estudo-biblico-catolico` | `count.js`; rotas por hash contadas à mão |
| conversando-com-catecismo | `catequeseemcancao` | pixel direto; telas e eventos |
| dicionario-acordes | `dicionario-acordes` | `fetch` direto; fila offline; desligável |
| tablatura-app | `tablatura-app` | igual ao dicionario-acordes |
| liturgia-do-dia | `liturgia-do-dia` | `count.js`; separa `/` (navegador) de `/app` (instalado) |
| pequenos-discipulos | `pequenos-dicipulos` (sic) | `count.js`; telas e eventos |
| jogos/ludo | `ludo` | `count.js`; eventos `partida/...` |

**Sem GoatCounter nas cópias locais:**
- os outros 22 jogos de `jogos/`;
- `diapasao-app`, `duo-learn`, `catechism-cross-reference`, `ludo-toy-box`, `partitura-play`, `mono-split` e as watchfaces.

As cópias locais podem estar desatualizadas em relação ao GitHub.

**Ideia do usuário:** deixar o painel genérico. A pessoa entra com a chave da API e o painel descobre e lê sozinho os sites da conta. Essa foi a direção escolhida.

---

## 4. Uma única chave para todos os sites: testes na API real

**Pergunta:** dá para gerar uma única chave da API que lê todos os sites da conta?

A documentação oficial (`/help/api` e `api.json`) não diz se o token vale para todos os sites nem se a API aceita chamadas do navegador. Por isso, os pontos foram testados com a chave real:

| Teste | Resultado |
|---|---|
| `/api/v0/me` | `permissions=127`, `sites=[-1]`: acesso total a todos os sites |
| `/api/v0/stats/total` em vários subdomínios com a mesma chave | funcionou em todos |
| `/api/v0/sites` num site **filho** | devolve só o próprio site |
| `/api/v0/sites` no site **principal** (`catequeseemcancao`, id 133416) | devolve **os 7 sites** |
| `/api/v0/sites/{id}` num site filho | página de erro em HTML |
| CORS (preflight e GET) | `Access-Control-Allow-Origin: *`, header `Authorization` permitido |
| Limite de requisições | `X-Rate-Limit-Limit: 4` por segundo |
| Paginação de `/stats/hits` | `exclude_paths=<ids separados por vírgula>` enquanto `more=true` |
| `total` de `/stats/total` | inclui eventos; visitas = `total - total_events` |
| `/stats/sizes` | `name` vem vazio; o `id` diz o tipo (`phone`, `tablet`, `desktop`, `desktophd`, `unknown`) |
| `/stats/toprefs` | `name` vazio significa acesso direto |

**Conclusão:** uma chave lê a conta inteira e o navegador pode chamar a API direto, sem proxy e sem GitHub Actions. Para listar todos os sites, o painel precisa do **site principal** da conta.

### Bug encontrado no pequenos-discipulos
O app envia os dados para `pequenos-dicipulos.goatcounter.com`, sem o "s" (`src/lib/analytics.ts:12`). O site na conta se chama `pequenos-discipulos`, e o GoatCounter mostra `received_data=false`: **o app nunca registrou nenhuma visita**. A correção é trocar o endereço no `analytics.ts`. Ela ainda não foi aplicada, porque fica em outro repositório.

---

## 5. Versão 2.0.0 do painel

**Pedido:**
- o painel deve achar sozinho os sites novos sempre que o site ou o PWA for atualizado;
- corrigir os bugs;
- adicionar melhorias comuns em painéis de acompanhamento;
- criar 4 temas;
- documentar a conversa.

### Arquivos
| Arquivo | Papel |
|---|---|
| `index.html` | estrutura da página, com CSP restritiva e sem script inline |
| `styles.css` | estilos e os 4 temas |
| `app.js` | toda a lógica: API, descoberta de sites, gráficos, exportação |
| `theme-init.js` | aplica o tema salvo antes de desenhar a página, sem piscar |
| `sw.js` | service worker real: offline e aviso de versão nova |
| `manifest.webmanifest`, `icon.svg` | instalação como app |

O `index.html` antigo, de arquivo único, foi substituído. Ele não estava no git, então não há cópia dele no repositório.

### Como o painel funciona
1. **Entrada:** só o site principal da conta e a chave da API. Não há mais usuário e senha fixos.
   - "Lembrar neste dispositivo" desmarcado: a chave fica no `sessionStorage` e some ao fechar o navegador.
   - Marcado: a chave fica no `localStorage`.
   - "Sair" apaga a chave e o cache.
2. **Descoberta dos sites:** toda atualização chama `/api/v0/sites` no site principal. O painel compara com a última lista salva:
   - site novo: aparece um aviso "Site novo encontrado na conta" e ele já entra no painel;
   - site removido: aparece um aviso.
3. **Quando atualiza:**
   - ao abrir o painel;
   - no botão "Atualizar" ou na tecla `R`;
   - na atualização automática (5, 15 ou 30 min);
   - ao voltar para a aba com dados de mais de 10 min;
   - quando a internet volta.
4. **Dados por site:**
   - `/stats/total` do período e do período anterior, sem números inventados;
   - `/stats/hits` com paginação até 500 rotas;
   - depois, em segundo plano, os detalhamentos (telas, sistemas, navegadores, países, origens e campanhas).
5. **Fila de requisições:** cerca de 3,4 req/s (o limite é 4). Em caso de `429`, o painel espera o tempo do header `X-Rate-Limit-Reset`.
6. **Cache local:** 10 minutos por site e período. "Atualizar" ignora o cache.

### Bugs corrigidos
- Todo texto vindo da API ou de JSON importado passa por escape. Uma CSP bloqueia scripts externos e inline. O JSON importado é validado e limpo campo a campo. O CSV exportado neutraliza fórmulas, como `=` no começo de uma célula.
- O período anterior é real, buscado na API. A variação mostra "novo" quando não havia dados antes.
- Trocar de período sempre busca os dados certos. Uma carga antiga é descartada se a pessoa mudar o filtro no meio dela.
- Paginação completa de `/stats/hits`.
- Service worker e manifest são arquivos reais. Quando há versão nova, o painel avisa com "Atualizar agora", sem recarregar sozinho.
- O tema é aplicado antes de desenhar a página, então não pisca.
- A busca tem debounce e redesenha só a tabela.

### Melhorias adicionadas
- **KPIs:**
  - visitas e eventos, com variação sobre o período anterior;
  - média diária;
  - melhor dia;
  - sites ativos.
- **Evolução no período:**
  - total e os 4 maiores sites, com troca entre Total, Visitas e Eventos;
  - linha tracejada do período anterior;
  - linha-guia e tooltip ao passar o mouse;
  - em "Hoje", gráfico por hora.
- **Tabela de sites:**
  - minigráfico de tendência, visitas, eventos, total, fatia do total, variação e último registro;
  - ordenação pelo título das colunas;
  - clique filtra o painel inteiro;
  - link ↗ para o site no GoatCounter.
- **Avisos automáticos:**
  - site novo ou removido;
  - site que nunca recebeu dados (pegou o bug do pequenos-discipulos);
  - sites sem registros em períodos de 7 dias ou mais;
  - queda de mais de 50%;
  - erro de leitura.
- **Páginas e eventos:**
  - filtro por tipo e busca;
  - ordenação e botão "Mostrar mais";
  - exportação em CSV.
- **Mapa de calor:**
  - dia da semana × hora, de segunda a domingo;
  - tooltip com o total e a média por dia.
- **Detalhamentos:**
  - telas, sistemas, navegadores, países, origens e campanhas;
  - top 5 + "Outros", somando todos os sites do filtro.
- **Gerenciar sites:**
  - nome de exibição para cada site;
  - ocultar sites do painel;
  - fica salvo neste navegador.
- **Período personalizado** com data inicial e final.
- **Exportar e importar snapshot JSON.** A exportação não leva a chave.
- **Impressão / PDF** com layout próprio.
- **Modo demonstração** com dados fictícios, para conhecer o painel sem chave.
- **Acessibilidade:**
  - foco visível;
  - `aria-pressed`, `aria-sort` e `aria-live`;
  - legenda sempre presente com 2 ou mais séries;
  - a tabela de sites serve como alternativa textual aos gráficos.

### Os 4 temas
| Tema | Estilo |
|---|---|
| **Meia-noite** | escuro azulado (padrão quando o sistema está no modo escuro) |
| **Grafite** | escuro neutro, destaque verde |
| **Claro** | claro neutro (padrão quando o sistema está no modo claro) |
| **Papel** | claro quente, tom sépia, destaque terracota |

As cores dos sites seguem uma paleta categórica de 8 cores, validada para daltonismo nos fundos dos 4 temas. Os temas escuros usam passos próprios, não uma simples inversão. A cor segue o site, pela ordem de criação na conta, e não muda quando a ordenação muda.

### Teste com a conta real
- Entrada com `catequeseemcancao` + chave: os 7 sites foram descobertos.
- Nos 30 dias, foram **264 visitas e 687 eventos**.
- O aviso de "nunca recebeu dados" apareceu para o `pequenos-discipulos`.
- Para simular um site novo, um site foi removido da lista salva. Ao recarregar, o aviso "Site novo encontrado" apareceu.
- O gráfico por hora ("Hoje"), os 4 temas, o mapa de calor e os detalhamentos foram conferidos no navegador.
- O aviso de versão nova do service worker apareceu, e "Atualizar agora" recarregou a página.
- "Sair" apagou a chave dos dois storages e limpou o cache.

---

## 6. Onde o token fica guardado

**Pergunta:** onde o token fica armazenado e quando é usado?

Na versão 2.0.0, o token ficava no `sessionStorage` por padrão. Com "Lembrar neste dispositivo" marcado, ficava no `localStorage`. Ele só ia no header `Authorization` das chamadas a `*.goatcounter.com`.

**Risco apontado:** todos os apps em `ederdandan.github.io` são a **mesma origem** e compartilham o `localStorage`. Qualquer outro app nesse domínio, ou uma biblioteca de terceiros comprometida, conseguiria ler um token salvo em texto puro.

## 7. Token cifrado com a senha do usuário (v2.1.0)

**Pergunta:** como criptografar a chave da API para deixá-la salva no navegador?

Opções avaliadas:

| Opção | Protege contra outros apps da mesma origem? |
|---|---|
| Senha do usuário derivando a chave (PBKDF2 + AES-GCM) | **sim** |
| Chave não exportável no IndexedDB, sem senha | não: qualquer script da origem pode pedir para decifrar |
| Windows Hello ou passkey (WebAuthn PRF) | sim, mas o suporte varia e o código é complexo |

**Decisão do usuário:** no primeiro acesso, a pessoa entra com usuário e senha, e essa senha vira a chave da criptografia.

### Como ficou
- **Primeiro acesso:** site principal, chave da API, usuário e senha (mínimo 8 caracteres, com confirmação).
  - A chave é validada no GoatCounter.
  - Depois, `{ token, site }` é cifrado e gravado em `localStorage["gch_vault"]`.
- **Acessos seguintes:** só usuário e senha. A senha decifra o cofre, e a chave da API passa a viver **só na memória da aba**.
- **Recarregar a página, "Bloquear" ou 30 minutos sem uso:** a chave sai da memória e o painel pede a senha de novo.
- **"Esqueci a senha / usar outra conta":** apaga o cofre, depois de confirmar na própria tela. Não há como recuperar a senha.
- **Chave recusada pelo GoatCounter (401):** o painel volta ao primeiro acesso, com o site e o usuário já preenchidos.
- **Migração:** um token antigo salvo em texto puro é apagado do storage ao abrir. Ele é usado uma única vez para preencher o primeiro acesso.
- **Senhas erradas:** depois de 3 tentativas, cada nova tentativa espera um pouco mais.

### Detalhes da criptografia
- A chave é derivada da senha com PBKDF2-SHA-256 (600.000 iterações, salt aleatório de 16 bytes), gerando uma chave AES-256.
- A cifra é AES-GCM, com IV aleatório de 12 bytes. O usuário entra como dado autenticado (`gch-vault-v1|<usuário>`).
- O storage guarda `{ v, user, kdf, iter, salt, iv, ct, createdAt }`. A senha nunca é salva.
- A senha errada é detectada porque o AES-GCM confere a integridade ao decifrar. Não existe hash da senha guardado.
- Exige contexto seguro (https ou localhost), porque usa a WebCrypto.

### Limites que continuam
- Quem copiar o cofre pode tentar adivinhar a senha fora do navegador. Por isso a senha precisa ser longa. A espera entre tentativas na tela não impede esse ataque.
- Com o painel destravado, um script malicioso rodando **dentro do próprio painel** ainda veria a chave. A CSP e o escape de todo texto reduzem esse risco.
- A proteção mais forte continua sendo hospedar o painel numa origem só dele.

### Testado no navegador (com a conta real)
- O primeiro acesso salvou o cofre, e nenhum valor do storage contém a chave em texto puro.
- Depois de recarregar, a tela pede a senha e o usuário já vem preenchido.
- Senha errada e usuário errado foram recusados com "Usuário ou senha incorretos.".
- A senha certa destravou. O usuário é aceito com qualquer combinação de maiúsculas e espaços (`TESTE ` = `teste`).
- "Bloquear" e "Esqueci a senha" funcionaram, e o cofre foi apagado ao final do teste.

---

## 8. Publicação e o problema do "parou de funcionar" (v2.1.1)

**Pedido:** subir na `main` para testar. O commit foi `a87a714`, e o usuário ativou o GitHub Pages em `https://ederdandan.github.io/dashboard/`.

**Relato:** "acessei a primeira vez, desloguei e não funciona mais; no celular também não consegui".

### Causa principal: limite da API por IP
- Além dos 4 req/s documentados, a API do GoatCounter tem um limite que não aparece na documentação: **500 chamadas por janela de alguns minutos, contadas por IP**.
  - Resposta: `X-Rate-Limit-Limit: 500`, `Retry-After: 412`, corpo "rate limited exceeded; try again in 6m52s".
  - Todos os aparelhos da mesma internet somam (computador e celular).
- Cada chamada com token gera antes uma checagem de CORS (`OPTIONS`), que também conta no limite.
- Uma carga completa da v2.1.0 fazia cerca de 65 chamadas (cerca de 130 contando as checagens):
  - 1 chamada para a lista de sites;
  - 3 por site (total, período anterior e rotas);
  - 6 de detalhamento por site.
  
  Quatro cargas bastavam para esgotar o limite.
- Com o limite estourado, o GoatCounter responde 429 **até na checagem de CORS**. O navegador então acusa erro de rede, e o painel mostrava "Sem conexão com o GoatCounter". Foi isso que impediu entrar de novo, no computador e no celular.

### Correções
- **Muito menos chamadas:**
  - o período anterior fica em cache por 12 h, porque é um período fechado;
  - os detalhamentos só carregam quando a pessoa rola até eles, e ficam em cache por 1 h;
  - sites que nunca receberam dados não fazem chamadas;
  - os números principais ficam em cache por 15 min;
  - a validação do primeiro acesso reaproveita a lista de sites;
  - "Atualizar" força a rede no máximo 1 vez por minuto;
  - a atualização automática passou a 15 min, 30 min ou 1 h, e respeita o cache.
- **Limite tratado:**
  - quando uma chamada falha por "rede", uma sonda sem token diferencia internet fora do ar de recusa do GoatCounter;
  - um 429 lê o tempo de espera (`Retry-After` ou o texto da resposta) e trava novas chamadas até lá. A trava fica salva, para recarregar a página não insistir;
  - aparece o aviso "Limite de uso da API do GoatCounter atingido", com o tempo restante;
  - o painel mostra os últimos dados salvos, mesmo vencidos, e tenta de novo sozinho no fim do bloqueio.
- **Primeiro acesso durante o limite:** a chave é salva cifrada sem conferir, com um aviso. Se ela estiver errada, o 401 leva de volta à tela de cadastro.
- **Celular:**
  - a tela de entrada cortava o topo em telas baixas, sem permitir rolar até ele. Agora o cartão centraliza quando cabe e rola quando não cabe;
  - os campos usam fonte de 16px, para o iPhone não dar zoom ao tocar.
- **Teclado e gerenciador de senhas:**
  - usuário e senha sem maiúscula automática nem corretor, que alteravam a senha digitada no celular;
  - a chave da API virou um campo de texto mascarado, para o gerenciador de senhas não salvar a chave como se fosse a senha do painel.

### Como evitar o limite de vez (opções discutidas)
1. **Economia de chamadas:** feita na v2.1.1. Resolve o uso normal.
2. **Snapshot por GitHub Actions:** um robô busca os dados a cada hora e grava um `data.json`. O painel lê esse arquivo, sem chamar a API. O limite deixa de existir para quem olha o painel. Os dados ficam até 1 h atrasados e, num repositório público, ficam públicos.
3. **Proxy com cache (Cloudflare Worker):** o Worker guarda a chave, chama a API a partir do próprio IP e entrega o mesmo cache para todos os aparelhos. Isso protege o limite da sua internet e os dados continuam privados. É mais uma peça para manter.

---

## 9. Guardar primeiro, atualizar quando precisar (v2.2.0)

**Ideia do usuário:**
- no primeiro acesso, guardar os dados no navegador;
- o botão "Atualizar" busca de novo e guarda;
- se a pessoa ficar um dia sem abrir, atualizar sozinho e guardar.

### Como ficou
- **Os dados ficam no IndexedDB**, banco `gch-hub`, com uma cópia em memória para abrir na hora. O IndexedDB comporta bem mais que o `localStorage`, que tem uns 5 MB divididos entre todos os apps de `ederdandan.github.io`. Dados guardados há mais de 45 dias são apagados.
- **Ao abrir o painel**, ele mostra o que está guardado **sem nenhuma chamada à API**. Isso vale até para a lista de sites.
- **A API só é chamada quando:**
  - a pessoa clica em **Atualizar** (ou aperta `R`), no máximo 1 vez por minuto;
  - os dados guardados têm **mais de 1 dia**. Em "Hoje", basta serem de outro dia;
  - ainda não há dados guardados para o período escolhido (7, 30 ou 90 dias, ou personalizado).
- **Cada período tem o seu conjunto guardado.** Voltar para um período já baixado não gasta chamadas.
- **A barra do topo mostra a data dos dados**, por exemplo "dados de hoje às 19:00" ou "dados de ontem às 18:59".
- **A atualização automática a cada X minutos saiu.** Uma checagem a cada 30 min, ao voltar para a aba e quando a internet volta só confere se os dados passaram de 1 dia. Ela não chama a API à toa.
- **Os sites novos** são procurados em toda atualização (manual ou diária).
- **"Apagar dados guardados e baixar de novo"** no menu limpa tudo e baixa outra vez.
- **"Remover conta deste navegador"** apaga também os dados guardados.

### Teste com a conta real
| Situação | Chamadas à API |
|---|---|
| Primeira entrada (30 dias) | 21 |
| Reabrir a página e destravar com a senha | **0** |
| Clicar em Atualizar | 15 (o período anterior é reaproveitado na mesma hora) |
| Clicar em Atualizar de novo em menos de 1 min | 0 (aviso na tela) |
| Trocar para 7 dias (ainda sem dados guardados) | 19 |
| Voltar para 30 dias (já guardado) | **0** |
| Reabrir com dados de 2 dias atrás | atualizou sozinho e guardou |

> Os dados de estatística guardados não são cifrados, só a chave da API é. Outros apps em `ederdandan.github.io` conseguiriam ler esses números, mas não a chave.

---

## 10. Tempo de expiração configurável (v2.3.0)

**Pedido:** deixar o tempo de expiração dos dados guardados como uma opção, explicando o risco de bloqueio com tempos muito baixos.

### Como ficou
- Novo seletor no topo: **"Auto: …"**. Ele define com que idade os dados guardados vencem e o painel busca de novo sozinho.
  - Opções: 15 min ⚠, 30 min ⚠, 1 hora, 3 horas, 6 horas, 12 horas, **1 dia (padrão)**, 3 dias, 7 dias e **nunca** (só manual).
  - A escolha fica salva no navegador (`gch_prefs.staleMin`).
- Ao escolher 15 ou 30 minutos, aparece um aviso sobre o limite da API.
- Em "nunca", o painel só busca dados novos no botão Atualizar. A exceção é um período que ainda não tem dados guardados.
- Em "Hoje", os dados também vencem quando o dia muda, exceto em "nunca".
- A checagem de vencimento roda a cada 5 a 30 min, proporcional ao tempo escolhido, e não gasta chamadas: só olha a data dos dados guardados.

### Por que um tempo baixo pode causar bloqueio
- Cada atualização completa faz cerca de **15 a 21 chamadas** à API. Com a checagem de CORS que o navegador faz antes de cada uma, são **30 a 40 requisições**.
- O GoatCounter bloqueia por alguns minutos (cerca de 7 no teste) quando passam de **~500 requisições numa janela de poucos minutos, por IP**.
- O limite é da **internet inteira**, não do aparelho. Somam:
  - o celular e o computador na mesma rede;
  - várias abas abertas do painel;
  - os detalhamentos (6 chamadas por site);
  - os cliques em "Atualizar";
  - cada período diferente aberto (7, 30 ou 90 dias), que tem a sua própria carga.
- Na conta: um aparelho com 15 min gasta umas 160 requisições por hora, longe do limite. Mas 3 aparelhos e algumas abas com 15 min, mais os detalhamentos e cliques em "Atualizar", chegam perto das 500 numa janela curta.
- **Se bloquear,** o painel mostra os dados guardados, avisa o tempo de espera, para de chamar a API e tenta de novo sozinho.
- **Recomendação:** 1 dia, ou entre 1 e 6 horas se quiser números mais frescos. Para algo pontual, use o botão Atualizar.

---

## 11. Tela de Ajustes e análise de usabilidade no celular (v2.4.0)

**Pedido:** juntar as opções (tempo de atualização, tema e outras) numa tela de Ajustes, que aparece depois de entrar. Analisar a usabilidade, principalmente no celular, onde o painel estava difícil de ver.

### Diagnóstico no celular (390 × 844, tamanho de iPhone)
| Problema | Medida antes |
|---|---|
| Topo fixo com 4 controles (Atualizar, Auto, Tema, Mais) | 166 px fixos, cerca de 20% da tela |
| Período em botões que quebravam a linha ("7 / dias") | filtros com 186 px |
| 5 indicadores um embaixo do outro | 683 px |
| Tabela de sites mais larga que a tela, cortando Visitas e Total | 812 px de largura, rolagem lateral |
| Tabela de páginas e mapa de calor com rolagem lateral | 530 px e 620 px |
| Página muito longa | 6.059 px de altura |

### O que mudou
- **Topo:** só o botão **Atualizar** e o botão **⚙ Ajustes**. No celular aparecem só os ícones, com 40 px de toque. A altura caiu de 166 para 60 px.
- **Ajustes:** no celular é uma folha que sobe de baixo; no computador é uma janela central. Fecha com ✕, com Esc ou tocando fora. Seções:
  - **Aparência:** os 4 temas como cartões, com amostra das cores.
  - **Atualização dos dados:**
    - a data dos dados guardados e o tempo de atualização automática;
    - uma explicação curta;
    - o **aviso de bloqueio, visível enquanto o tempo for 15 ou 30 min**;
    - o botão "Apagar dados guardados e baixar de novo".
  - **Gráfico:** "Mostrar o período anterior", que saiu da barra de filtros.
  - **Sites:** renomear ou ocultar.
  - **Exportar e importar:** CSV, JSON, importar snapshot e imprimir.
  - **App:** instalar como app e a versão.
  - **Conta:** conta e usuário, "Bloquear" e "Remover conta deste aparelho". Em demonstração vira "Sair para a tela de entrada".
- **Filtros no celular:** o período ocupa a largura toda sem quebrar a linha ("Personalizado" virou "Outro"), com o seletor de site embaixo. A altura caiu de 186 para 111 px.
- **Atalhos de seção** (Resumo, Evolução, Sites, Páginas, Horários, Detalhes): uma faixa rolável que aparece em telas de até 900 px.
- **Indicadores** em 2 colunas no celular: de 683 para 349 px.
- **Tabelas viram cartões no celular**, sem rolagem lateral:
  - **site:** nome, total, tendência, variação, fatia e, na última linha, visitas, eventos e último registro;
  - **página:** rota, contagem, site, tipo e barra.
- **Páginas e eventos:** no celular mostram 10 por vez, em vez de 25.
- **Mapa de calor** cabe na tela, com rótulos de hora a cada 3 h.
- **Detalhamentos em abas no celular** (Telas, Sistemas, Navegadores, Países, Origens, Campanhas), um por vez: de 1.257 para 260 px.
- **Gráfico de evolução:** mais baixo no celular (220 px) e com menos rótulos de data.

**Resultado:** a página no celular caiu de **6.059 para 3.971 px** de altura, sem nenhuma rolagem lateral. No computador, o layout continua o mesmo, com o topo mais limpo.

---

## 12. Continuar conectado e arrastar para atualizar (v2.5.0)

**Relato:** no celular, arrastar a tela para baixo para atualizar sempre pedia a senha de novo. O pedido foi uma expiração de 1 dia.

### Causa
Arrastar para baixo no topo da página é o "puxar para atualizar" do navegador, que **recarrega a página inteira**. A chave da API decifrada existia só na memória da aba, então sumia a cada recarga, e a senha era pedida de novo.

### Correções
1. **Arrastar para atualizar sem recarregar a página.**
   - `overscroll-behavior-y: contain` desliga o gesto nativo do navegador.
   - O painel tem o próprio gesto: uma pílula "Puxe para atualizar" / "Solte para atualizar" aparece no topo, e ao soltar ele atualiza os dados (o mesmo que o botão Atualizar), sem perder a sessão.
2. **Continuar conectado neste aparelho** (Ajustes → Conta). Opções: não, 1 hora, 8 horas, **1 dia (padrão)** e 7 dias.
   - Ao entrar com a senha, a chave da API é cifrada de novo com uma **chave AES aleatória e não exportável**. Os bytes dessa chave nunca saem do navegador.
   - O par fica no IndexedDB `gch-session`, com a data de expiração.
   - Dentro do prazo, recarregar, arrastar ou reabrir o app entra direto, sem senha e sem chamadas à API.
   - Os Ajustes mostram até quando o aparelho fica conectado, por exemplo "Conectado até amanhã às 19:20".
   - **Bloquear**, **Remover conta**, chave recusada pelo GoatCounter ou prazo vencido apagam a sessão e voltam a pedir a senha.
   - Com o "continuar conectado" ativo, sai o bloqueio por 30 min sem uso, que voltaria a pedir a senha. Com "não", ele continua valendo.

### Troca de segurança
Durante o prazo, a senha não está protegendo a chave da API neste aparelho. Um script de outro app em `ederdandan.github.io` poderia pedir ao navegador para decifrá-la, mas não conseguiria copiar a chave AES. Por isso:
- o prazo é limitado;
- existe a opção "não";
- a dica nos Ajustes sugere "não" para aparelho compartilhado.

### Teste com a conta real
| Situação | Resultado |
|---|---|
| Entrar, depois recarregar a página | entrou direto, sem senha, com 0 chamadas à API |
| Gesto de arrastar (eventos de toque) | "Solte para atualizar" e depois atualizou os dados, continuando conectado |
| Bloquear e recarregar | pediu a senha |
| Escolher "não" e recarregar | pediu a senha |

Depois da publicação, o usuário confirmou no celular que arrastar para atualizar não pede mais a senha. No primeiro teste, a versão nova ainda estava sendo publicada.

> Entre as versões 2.5.0 e 2.6.0 entrou o commit `5dbe514`, de outra sessão: métricas de uso anônimas do próprio painel (site `goatcounter-hub`), por um script local `analytics.js`, sem `count.js` externo.

---

## 13. Avisos no sininho (v2.6.0)

**Pedido:**
- os avisos estavam empurrando o conteúdo do painel para baixo; eles devem ficar num canto, para quem quiser ver;
- um aviso já visto ou fechado não deve aparecer de novo.

### Como ficou
- **Sininho 🔔 no topo**, entre Atualizar e Ajustes. O número sobre ele mostra só os avisos **novos**: em amarelo para atenção, em vermelho para erro ou limite da API. Sem avisos novos, não aparece número.
- **Os avisos saíram do corpo da página.** No celular, os indicadores agora começam logo abaixo dos filtros.
- **Painel de avisos:** no celular é uma folha que sobe de baixo; no computador é uma janela.
  - Os avisos novos ficam em cima.
  - Os **já vistos** ficam no fim, mais apagados, sob "Já vistos".
  - Botão "Fechar todos".
- **Visto:** abrir o painel marca como vistos os avisos da lista. Eles param de contar no sininho, mas continuam no painel para consulta.
- **Fechado (✕):** o aviso some de vez, mesmo recarregando ou reabrindo o app.
- Os avisos vistos e fechados ficam guardados no navegador (`gch_alerts`, os 300 mais recentes) e são apagados com "Remover conta".
- **Um problema novo do mesmo tipo volta a avisar:**
  - um novo bloqueio da API;
  - uma queda em outro dia ou período;
  - sites sem registros em outro período.
  
  Fechar um desses avisos não esconde os próximos.
- No celular, o título "GoatCounter Hub" ficou numa linha só, para caber com os três botões.

### Teste (celular, modo demonstração)
| Situação | Resultado |
|---|---|
| Aviso novo | sininho com "1" |
| Abrir o painel e recarregar | sininho sem número; o aviso fica em "Já vistos" |
| Fechar no ✕ e recarregar | painel vazio: "Nenhum aviso. Tudo certo por aqui." |

---

## Pendências
- **Corrigir o pequenos-discipulos:** trocar `pequenos-dicipulos` por `pequenos-discipulos` em `src/lib/analytics.ts:12`.
- **Os 22 jogos sem métricas:** decidir entre um site por jogo ou um site `jogos` com prefixo no caminho. Nos dois casos, a sugestão é usar como base o `dicionario-acordes/js/analytics.js`, que tem fila offline, respeita `skipgc` e ignora `localhost`.
- **Origens sempre "Direto":** os apps quase não mandam referrer. Para medir campanhas, use `?utm_campaign=` ou `?ref=` nos links divulgados.
- **Publicar uma versão nova do painel:** mude `CACHE_VERSION` em `sw.js` para os usuários do PWA receberem o aviso "Versão nova disponível".
