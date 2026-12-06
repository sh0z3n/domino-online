# Domino Online - deploy on your VPS

Algerian domino multiplayer: duel (2 players, souk to dig in) and teams (4 players, 2 vs 2).
Match to 100 bent. Server validates every move.

## 1. Upload to the VPS (from your PC)

```bash
scp domino-online.zip ubuntu@145.241.173.55:~/
ssh ubuntu@145.241.173.55
unzip domino-online.zip -d ~/domino-online
cd ~/domino-online
npm install --omit=dev
```

## 2. Open port 3000

Oracle Console: Networking > Virtual Cloud Networks > your VCN > Security Lists >
Default Security List > Add Ingress Rule: Source 0.0.0.0/0, TCP, destination port 3000.

On the VPS itself:

```bash
sudo iptables -I INPUT -p tcp --dport 3000 -j ACCEPT
sudo netfilter-persistent save
```

## 3. Run it as a service (survives reboot)

```bash
sudo cp ~/domino-online/domino.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now domino
systemctl status domino --no-pager | head -5
```

## 4. Play

Open http://145.241.173.55:3000 in a browser.
Create a room (duel or teams), send the 4-letter code to your friends, they join with the code.

## Notes

- This does not touch your musee server (different port, different service).
- Logs: journalctl -u domino -f
- Restart: sudo systemctl restart domino
