[English version](README.en.md)

# Scanner

Application web de numérisation de documents, en PHP et JavaScript, installable comme application (PWA).

Version 5.6.0

## Fonctionnalités

Cette liste est établie d'après les composants présents dans le dépôt.

- Interface web installable (manifeste, service worker et icônes fournis).
- Détection des coins d'un document avec un modèle ONNX (DocCornerNet), exécuté dans le navigateur via ONNX Runtime Web.
- Redressement des pages déformées avec le modèle UVDoc.
- Traitement d'image avec OpenCV.js, dans un worker dédié.
- Détection de l'orientation de la page.
- Reconnaissance de texte (OCR) avec Tesseract, données de langue française et anglaise incluses.
- Lecture et écriture de fichiers PDF côté client (`pdfreader.js`, `pdfwriter.js`).
- Génération de QR codes.
- Partie serveur en PHP : API, stockage, chiffrement, authentification à deux facteurs de type TOTP, module cloud et OAuth.
- Les bibliothèques et modèles sont embarqués dans `scan/vendor/`, sans dépendance chargée depuis un CDN.

## Installation

Le projet est une application web à héberger sur un serveur PHP avec Apache (des fichiers `.htaccess` et `.user.ini` sont fournis).

1. Copier le dossier `scan/` sur le serveur, à l'emplacement voulu.
2. Remplacer les valeurs indiquées dans la section Configuration.
3. Vérifier que PHP peut écrire dans les dossiers `scan/private/data/` et `scan/OUTPUT/`.
4. Servir le site en HTTPS : les navigateurs l'exigent pour l'accès à la caméra et pour les service workers.

Le fichier `GUIDE_INSTALLATION.md` détaille la procédure.

## Utilisation

Ouvrir dans un navigateur l'adresse du dossier `scan/` sur votre serveur (par exemple `https://votre-domaine/scan/`). L'application peut ensuite être ajoutée à l'écran d'accueil depuis le navigateur, grâce au manifeste PWA.

L'accès est contrôlé par la configuration serveur (mot de passe dont l'empreinte est renseignée dans `config.php`).

## Configuration

Les valeurs suivantes sont à remplacer dans `scan/private/config.php` :

| Valeur | Rôle |
|---|---|
| `VOTRE_APP_SECRET` | Secret de l'application |
| `VOTRE_ENC_KEY` | Clé de chiffrement |
| `VOTRE_PASSWORD_HASH` | Empreinte (hash) du mot de passe d'accès |
| `VOTRE_APP_KEY` | Clé de l'application |

Ne publiez jamais vos vraies valeurs dans un dépôt public. Le dossier `private/` est protégé par un `.htaccess` : vérifiez qu'il n'est pas accessible depuis l'extérieur.

## Structure du projet

```
GUIDE_INSTALLATION.md   Guide d'installation
scan/
  index.php             Page principale
  api.php, oauth.php    Points d'entrée serveur
  lib/                  Code PHP (bootstrap, stockage, crypto, TOTP, cloud)
  assets/               CSS, JavaScript, workers (OpenCV, OCR, orientation, UVDoc, ML), icônes
  vendor/               Bibliothèques et modèles embarqués
  private/              Configuration et données (accès interdit depuis le web)
  OUTPUT/               Dossier de sortie
  manifest.webmanifest, sw.js   PWA
```

## Licence

MIT. Les composants tiers de `scan/vendor/` conservent leurs propres licences, fournies dans chaque sous-dossier.

## Auteur

Yann PHILIPPE - FLOWIM
