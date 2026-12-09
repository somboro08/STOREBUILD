# Whatstore

Application de commerce pour boutiques (type chaînes WhatsApp) : catalogue en ligne et en magasin, caisse, stock, commandes, et paiement en ligne **facultatif** avec caisse marchande. Site : https://whatstore.store

```
.
├── api/        Serveur Node.js / Express + PostgreSQL (paiement, caisse, synchronisation, catalogue)
├── frontend/   Application Flutter (Android, iOS)
└── .github/    Intégration continue : build de l'APK, tests de l'API
```

## Démarrer

**API** (Node ≥ 20) :
```bash
cd api
npm install
npm run dev          # base embarquée en développement, aucune installation de PostgreSQL requise
npm test             # 14 tests
```

**Application** (Flutter) :
```bash
cd frontend
flutter pub get
flutter run
```
Par défaut l'application fonctionne en mode local (données de démonstration). Pour la connecter au serveur : `frontend/lib/brand.dart` (`apiBaseUrl`, `demoData = false`).

## Documentation
| Sujet | Fichier |
|---|---|
| Mettre l'API en ligne sur un VPS | `api/docs/DEPLOY.md` |
| Paiement, caisse, retraits, prestataire | `api/docs/PAYMENTS.md` |
| Contrat entre l'application et l'API | `frontend/docs/API_CONTRACT.md` |
| Publication sur les stores, liens profonds | `frontend/docs/PLATFORM_SETUP.md`, `frontend/docs/STORE_LISTING.md` |
| L'application en détail | `frontend/README.md` |
