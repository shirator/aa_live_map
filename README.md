# ArcheAge Classic — Live Map

Site de mapa interativo em tempo real para **ArcheAge Classic**, com sincronização por **Chave de Sala**, rastreamento de amigos e camada de **Treasure Maps** do inventário.

## 1. Instalar o Addon no Jogo
O addon já está em:
`Documents\AAClassic\Addon\aa_live_map\main.lua`

No jogo:
1. Ative o addon **AA Live Map** no gerenciador de addons (ou adicione `aa_live_map` ao `addons.txt`) e dê `/reload`.
2. Ele cria e atualiza automaticamente o arquivo `Documents\AAClassic\Addon\aa_live_map\live_state.lua` a cada ~0.8s.
3. Comandos no chat:
   - `!livemap` — mostra status e quantos Treasure Maps foram encontrados no inventário
   - `!livemap toggle` — pausa/retoma a exportação
   - `!livemap maps` — ativa/desativa o envio de Treasure Maps

## 2. Rodar o Site Localmente
```bash
npm install
npm start
```
Abra `http://localhost:3000` no **Chrome** ou **Edge**.

1. Clique em **Gerar Chave** (ou digite sua própria chave) e clique em **Entrar**.
2. Clique em **Conectar ao Jogo (`live_state.lua`)** e selecione `Documents\AAClassic\Addon\aa_live_map\live_state.lua`.
3. *(Opcional — Firefox)*: rode o bridge no terminal:
   ```bash
   node bridge.js --url ws://localhost:3000 --key SUA-CHAVE
   ```

## 3. Subir Grátis na Internet (Render / Railway)
Para seus amigos acessarem por um link público:
1. Suba a pasta `aa_live_map_web` para um repositório no GitHub.
2. No [Render](https://render.com) (plano Free): **New > Web Service** -> conecte o repo ->
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
3. Assim que publicar (`https://seu-mapa.onrender.com`), basta mandar o link com `?key=SUA-CHAVE` para seus amigos!
