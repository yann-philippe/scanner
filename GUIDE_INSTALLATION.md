# FLOWIM Scan v2.5.6 - Guide d'installation

Webapp de numérisation : photo > redressement auto > blanchiment > OCR local > PDF cherchable > stockage chiffré sur le serveur + envoi Dropbox / Google Drive.

## 0. Prérequis

- Hébergement Apache avec HTTPS (flowim.studio : OK)
- PHP 7.4 minimum (8.1+ conseillé) avec les extensions **sodium** et **curl** (présentes par défaut chez OVH, o2switch, etc.)
- Téléphone : iOS 16.4+ ou Android Chrome récent

## 1. Déploiement

1. Envoyer le dossier `scan/` à la racine web, pour obtenir `https://example.com/scan/`.
2. Vérifier que les fichiers cachés sont bien envoyés : `.htaccess` (racine, `lib/`, `private/`, `OUTPUT/`) et `.user.ini`.
3. Si le site est un WordPress : rien à faire, `/scan/` est un vrai dossier, WordPress ne l'intercepte pas.

## 2. Configuration (assistant)

1. Ouvrir `https://example.com/scan/` : l'assistant d'installation s'affiche avec des vérifications (toutes doivent être vertes).
2. Choisir un mot de passe (12 caractères min.).
3. Copier les 2 lignes générées dans `private/config.php` (à la place des lignes vides existantes) et renvoyer le fichier.
4. **Sauvegarder `enc_key` dans votre gestionnaire de mots de passe.** Sans elle, les PDF stockés sont irrécupérables. Ne jamais la changer après la première utilisation.
5. Recharger la page : l'écran de connexion apparaît.
6. **Double authentification (recommandé)** : dans l'app, Réglages > Double authentification > **Activer (QR code)**.
   - Sur le téléphone : bouton **Ajouter sur ce téléphone**. L'app Mots de passe de l'iPhone (iOS 18+) s'ouvre et enregistre FLOWIM Scan d'un geste. Sur Android : Google Authenticator.
   - Depuis un ordinateur : scanner le QR code avec l'appareil photo du téléphone.
   - Saisir le code affiché pour confirmer. Ensuite, à la connexion, l'iPhone propose le code automatiquement au-dessus du clavier.

## 3. Dropbox

1. https://www.dropbox.com/developers/apps > **Create app**
2. **Scoped access** > **App folder** > nom : `FLOWIM Scan`
3. Onglet **Permissions** : cocher `files.content.write` > **Submit** (AVANT la première connexion)
4. Onglet **Settings** > **Redirect URIs** : ajouter `https://example.com/scan/oauth.php`
5. Copier **App key** et **App secret** dans `config.php` > `dropbox`
6. Dans l'app : Réglages > Dropbox > **Connecter**

Les PDF arrivent dans `Dropbox/Applications/FLOWIM Scan/` (sous-dossier possible via `folder`). L'app n'a accès qu'à ce dossier.

## 4. Google Drive

1. https://console.cloud.google.com > créer un projet `FLOWIM Scan`
2. **API et services** > **Bibliothèque** > activer **Google Drive API**
3. **Écran de consentement OAuth** : type **Externe**, nom de l'app, votre e-mail. Scope : `.../auth/drive.file`
4. **Publier l'application** (statut "En production"). Important : en mode "Test", Google coupe l'accès tous les 7 jours. Le scope `drive.file` ne demande pas de validation Google.
5. **Identifiants** > **Créer des identifiants** > **ID client OAuth** > **Application Web**
   - URI de redirection autorisé : `https://example.com/scan/oauth.php`
6. Copier **ID client** et **Code secret** dans `config.php` > `gdrive`
7. Dans l'app : Réglages > Google Drive > **Connecter** (ignorer l'avertissement "application non validée" : Paramètres avancés > Accéder)

Les PDF arrivent dans le dossier `Scans` de votre Drive (créé automatiquement). L'app ne voit que les fichiers qu'elle a créés.

## 5. Installer sur le téléphone

- iPhone (Safari) : Partager > **Sur l'écran d'accueil**
- Android (Chrome) : menu > **Installer l'application**

## 6. Utilisation

- Bouton central : **scanner en rafale**. La caméra s'ouvre en direct, le contour du document s'affiche (vert = bien cadré, orange = consigne affichée). **Déclenchement manuel** par défaut (bouton « Manuel/Auto » en haut, ou Réglages). **Flash** : la lampe s'allume uniquement le temps de la prise (≈0,5 s), bouton éclair pour l'activer/désactiver (visible seulement si le navigateur donne accès à la lampe).
- Détection des coins : réseau de neurones **DocCornerNet** (≈2 Mo, exécuté sur le téléphone, rien n'est envoyé) combiné au moteur OpenCV, qui affine ensuite les bords au sous-pixel. Désactivable dans Réglages.
  - **Auto** (par défaut) : la photo part toute seule uniquement lorsque le document est détecté avec une confiance suffisante, suffisamment grand dans le cadre, net, correctement exposé et stable. Un message indique quoi corriger (rapprochez-vous, stabilisez, ajoutez de la lumière, cadrez les quatre bords, etc.). Tournez la page : l'app attend la page suivante et recommence.
  - **Manuel** : touchez « Auto » pour basculer, puis déclenchez vous-même.
  - Icône appareil photo en haut à droite : une photo pleine résolution avec l'appareil photo iOS (utile pour les très petits caractères).
  - Chaque page est analysée par plusieurs passes complémentaires (contours, couleur/fond, contraste local et structure du contenu), puis redressée, orientée et nettoyée en arrière-plan pendant que vous continuez. En cas de confiance insuffisante, l'app force la vérification manuelle des quatre coins au lieu de valider un mauvais recadrage.
- Réglage de page (toucher une vignette) : **Auto** (fond blanc pur, texte noir, couleurs ravivées) / Couleur / Gris / N&B / Original, curseur d'intensité, recadrage manuel (loupe), rotation.
- "Page suiv." : valide et relance directement l'appareil photo.
- **Terminer** : titre modifiable (pré-rempli `AAAA-MM-JJ_`), **taille du PDF** (Qualité maximale / Compact ≈150 dpi / Minimal ≈100 dpi), OCR, choix Dropbox / Drive.
- Prise de vue : son d'obturateur + coche verte « Page n » + vignette mise à jour immédiatement. À l'appui, l'app garde l'image la plus nette d'une courte rafale (~0,4 s). Toucher l'image relance la mise au point si le navigateur le permet.
- Réglage des pages : « Page 8/15 » ; le glissement entre pages est instantané quand rien n'a été modifié.
- Accueil à deux onglets : **Scan en cours** et **Mes documents** (PDF déjà enregistrés sur le serveur, avec vignette).
- Pages du scan en cours (iPhone) :
  - **appui long puis glisser** : déplacer une page (ou tout le bloc sélectionné) ; relâcher sans bouger : passe en sélection ;
  - en sélection, **glisser horizontalement** sur les vignettes puis descendre/monter : sélection en série (comme dans Photos) ; toucher : cocher/décocher ; **Tout / Aucun** ;
  - actions groupées : **Pivoter**, **Filtre**, **Supprimer** (avec **Annuler** pendant 7 s).
- Mes documents : toucher un document = Voir, Partager (feuille de partage iOS : AirDrop, Mail...), Télécharger, **Modifier les pages** (le PDF est rouvert : pages à réordonner, recadrer, supprimer ; à l'enregistrement, option « Remplacer l'original »), Ajouter au scan en cours, Renommer, Envoyer vers un cloud, Supprimer. Sélection multiple : **Assembler** plusieurs PDF en un seul, suppression groupée.
- **Importer** accepte aussi des PDF (depuis Fichiers) : les pages image sont reprises (PDF FLOWIM : complet ; autres PDF : pages JPEG).
- Recadrage : 4 coins + **4 points de milieu de côté** pour courber un bord (page de livre). Double-tap sur un point : bord droit. « Bords droits » : annule toute courbure.

## 7. Sécurité mise en place

| Couche | Mesure |
|---|---|
| Accès | Mot de passe Argon2id + TOTP 2FA (anti-rejeu), blocage IP après 5 échecs (durée doublée à chaque récidive) |
| Session | Cookie HttpOnly / Secure / SameSite, liée au navigateur, expiration inactivité 12 h et max 7 jours, sessions stockées dans `private/data` |
| Requêtes | Jeton CSRF + contrôle d'origine sur toute action, HTTPS forcé, HSTS |
| Navigateur | CSP stricte (aucun script externe, aucun inline), anti-iframe, no-referrer |
| Stockage | PDF chiffrés (XChaCha20-Poly1305, libsodium) avec noms aléatoires ; index et jetons Dropbox/Drive chiffrés ; écrasement avant suppression |
| Serveur | `private/`, `lib/`, `OUTPUT/` refusés par `.htaccess` (404) + garde PHP ; seuls `index.php`, `api.php`, `oauth.php` exécutables |
| Traitement | Photos, OCR et PDF générés sur le téléphone : rien ne transite par un service tiers |
| Traçabilité | Journal `private/data/audit.log` (connexions, envois, téléchargements, sans titres) |

### Contrôles après installation (doivent tous répondre 404 ou 403)

- `https://example.com/scan/private/config.php`
- `https://example.com/scan/OUTPUT/`
- `https://example.com/scan/lib/bootstrap.php`
- `https://example.com/scan/private/data/audit.log`

### Durcissement optionnel

- Déplacer `data_dir` et `output_dir` **hors du dossier web** (ex. `/home/votrecompte/scan-data/...`) dans `config.php`, si l'hébergement le permet.
- `retention_days` : purge automatique des PDF du serveur après N jours (les copies Dropbox/Drive restent).
- `encrypt_at_rest => false` uniquement si vous voulez récupérer les PDF en clair par FTP (déconseillé).

## 8. Dépannage

- **"Fichier trop volumineux"** : la limite PHP s'affiche dans Réglages > Serveur. `.user.ini` la porte à 64 Mo (prise en compte après ~5 min). Sinon réglez `upload_max_filesize` / `post_max_size` dans le manager de l'hébergeur.
- **Bloqué après erreurs de mot de passe** : attendre, ou supprimer `private/data/ratelimit.enc` par FTP.
- **Téléphone perdu (2FA)** : supprimer `private/data/2fa.enc` par FTP, se reconnecter avec le mot de passe seul, puis réactiver la 2FA.
- **Mot de passe oublié** : vider `password_hash` dans `config.php`, l'assistant réapparaît (garder `enc_key` : il est conservé tel quel).
- **Dropbox / Drive "autorisation expirée"** : Réglages > Connecter à nouveau. Échecs d'envoi : bouton de renvoi dans l'historique.
- **La caméra en direct ne s'ouvre pas** : autoriser la caméra pour flowim.studio (Réglages iOS > Safari > Caméra, ou la question posée au lancement). Sinon, Réglages de l'app > Prise de vue > Appareil photo iOS.
- **Mise à jour** : remplacer les fichiers sauf `private/config.php` et `private/data/`, `OUTPUT/`.

## 9. Composants tiers (inclus, auto-hébergés)

- OpenCV.js 5 (Apache 2.0) : `vendor/opencv/`
- Tesseract.js-core 7 + données `fra`/`eng` best_int (Apache 2.0) : `vendor/tesseract/`, `vendor/tessdata/`
- qrcode-generator (MIT) : `vendor/qrcode/`
- DocCornerNet LEAN + ONNX Runtime Web minimal 1.27 (MIT, projet scanic / scanic-ml) : `vendor/docml/`
- PP-LCNet_x1_0_doc_ori (PaddleOCR, Apache-2.0) : classifieur d’orientation 0°/90°/180°/270° chargé à la demande ; copie locale optionnelle `vendor/docml/doc_orientation.onnx`
- UVDoc (Apache 2.0, poids via Hugging Face fredcallagan/uvdoc-grid-onnx) + ONNX Runtime Web 1.30 complet (MIT) : `vendor/uvdoc/` (voir `vendor/uvdoc/README.txt`)
- Générateur PDF : développé sur mesure (aucune dépendance)

Premier lancement sur le téléphone : ~20 Mo de moteurs locaux, puis **~6,8 Mo supplémentaires uniquement si l’orientation automatique est utilisée**. À la première utilisation, FLOWIM essaie d’abord une copie locale `vendor/docml/doc_orientation.onnx`, puis demande le modèle à son propre serveur : le serveur le télécharge une seule fois depuis Hugging Face, vérifie son SHA-256 et le garde dans `private/data/models/`. Un téléchargement direct par le navigateur existe en dernier recours. **Aucune photo n’est envoyée à Hugging Face** : seul le fichier du modèle est téléchargé. Pour un fonctionnement totalement auto-hébergé/offline dès le premier lancement, placer le fichier ONNX sous `vendor/docml/doc_orientation.onnx`.

## Historique des versions

- **2.5.6** : nouveau moteur « **Aplatir la page** » : **redressement des lignes de texte** (pages de livre). Les lignes sont détectées sur la page redressée, modélisées une à une (polynôme), puis chaque colonne est décalée verticalement pour que toutes deviennent droites ; 2 passes composées (la 2e rattrape les fins de ligne qui remontent vers la reliure), un seul rééchantillonnage pleine résolution, bords du cadrage conservés. Rapide (~0,3 à 0,6 s), sans modèle à télécharger. UVDoc n'est plus utilisé qu'en secours, pour les pages sans lignes de texte (photo, schéma). Aussi en lot (sélection > « Aplatir »). Sur une vraie page de livre, l'écart des fins de ligne passe de plusieurs interlignes à quasi nul.
- **2.5.5** : **aperçu de réglage** : la page tient entièrement dans la zone (le bas était coupé et un vide apparaissait en haut depuis l'ajout du bouton IA). **Aplatissement IA** : le cadrage fait foi, tous les bords de la grille UVDoc sont recalés sur les coins/bords du cadrage (UVDoc débordait souvent sur le clavier / la table au-dessus de la page) ; UVDoc ne fournit plus que la déformation intérieure. **Restes de fond** : profondeur traitée portée de 5 à 8 % (10 % dans les coins), pour les bandes de fond larges et les coins de livre qui plongent vers la reliure.
- **2.5.4** : **aplatissement IA par lot** (sélection de pages > « Aplatir IA » : modèle chargé une fois pour tout le lot, puis rendus). Aplatissement : le pourtour de la grille UVDoc n'est plus recalé sur le cadrage droit dès que l'écart dépasse 0,6 % (au lieu de 2 %), ce qui « redéformait » les premières/dernières lignes d'un livre. Effacement des liserés de bord (2.4.4) rendu beaucoup plus prudent : un titre courant gris pouvait être entamé. Désormais seule une suite continue « fond clair + liserés fins » partant du bord est effacée ; tout contenu (texte même gris, franges de lettres, filets) arrête l'effacement.
- **2.5.3** : correctif iPhone « no available backend found : wasm RangeError : out of memory ». Chaque moteur ONNX Runtime réservait 4 Go d'espace mémoire WASM partagé (réservation immédiate sur iOS) : au 3e moteur (coins + orientation + UVDoc), Safari refusait. Plafond ramené à 256 Mo par moteur (UVDoc mesuré à 69 Mo en pic, DocCornerNet et orientation bien en dessous). Avant l'aplatissement IA, les moteurs secondaires (coins, orientation, OCR, suivi live) sont libérés, et UVDoc est libéré juste après le calcul de sa grille. Cache `vendor/` renouvelé (`fscan-vendor-2`) pour forcer la mise à jour des moteurs modifiés.
- **2.5.2** : **aplatissement IA UVDoc** (repris du prototype 2.5.0) sur la base stable 2.4.4 : bouton « Aplatir la page (IA) » dans le réglage d'une page (surligné quand une courbure est détectée), 100 % sur l'appareil. Chaîne : pré-redressement par les 4 coins (+6 % de marge) → UVDoc (grille 45 × 31, ~2 à 5 s) → recalage du pourtour de la grille sur les bords détectés → un seul rééchantillonnage pleine résolution → effacement des restes de fond (comme en 2.4.4). Rien n'est chargé tant que le bouton n'est pas utilisé ; moteur libéré en revenant à l'accueil. Recadrer une page annule son aplatissement. Poids du modèle (31,6 Mo) non livrés : copie locale `vendor/uvdoc/UVDoc_grid.onnx.data`, sinon téléchargés une fois par le serveur depuis Hugging Face (SHA-256 vérifié, `private/data/models/`), sinon en direct. Corrections du prototype : l'annulation d'un réglage restaurait mal l'aplatissement (identifiant au lieu de la grille) ; fichier de poids manquant dans le zip 2.5.0.
- **2.4.4** : effacement des **liserés de bord de feuille** quand le fond ressemble au papier (autre feuille dessous, table blanche, liasse de reçus) : l'ombre grise/beige du bord, même ondulée, n'était pas vue comme du fond. Critères : trait fin, long et continu le long du bord (le texte, fragmenté, est ignoré), jamais noir (l'encre n'est jamais effacée), à moins de 5 % du bord, rien d'imprimé entre lui et le bord. Tout ce qui est entre le bord et ce liseré est repeint couleur page.
- **2.4.3** : **suppression des restes de fond** (table, ombre) au bord des pages redressées : la couleur du fond est mesurée dans la photo juste à l'extérieur du cadrage, celle du papier juste à l'intérieur ; les zones de fond reliées au bord (jusqu'à 5 % de la page) sont repeintes avec la couleur de la page (papier, ou bandeau coloré prolongé). Garde-fous : côté ignoré si la page touche le cadre photo ou si fond et papier ont la même couleur ; une zone qui s'enfonce au-delà de 5 % est considérée comme du contenu (bandeau, photo) et conservée. ~70 ms par page. Désactivable : Réglages > « Effacer les restes de fond au bord des pages ». **Vignettes recadrées et traitées** dès la prise de vue et l'import (calculées sur l'image de détection, ~50-150 ms), au lieu de la photo brute. Moteurs `vendor/` gardés en cache d'une version à l'autre (repris du prototype 2.5).
- **2.4.2** : nouveau moteur d’**orientation automatique neuronale** des documents (PaddleOCR PP-LCNet, 0°/90°/180°/270°). L’ancien détecteur morphologique, bon pour horizontal/vertical mais peu fiable pour distinguer le sens du texte, n’est plus autorisé à tourner automatiquement les pages. En cas de confiance insuffisante, aucune rotation n’est inventée. Le modèle est chargé après la rafale et l’export attend sa disponibilité avant de rendre le lot, sans ralentir la prise de vue. Nouveau son d’obturateur plus court/doux avec retour haptique discret.
- **2.4.1** : nettoyage automatique optionnel des photos sources, rendus temporaires et brouillon IndexedDB après sauvegarde réussie ; purge manuelle dans Réglages > Stockage local. Les moteurs statiques restent en cache.
- **2.4.0** : version stabilité/performance mobile. Le dewarp courbe devient expérimental et désactivé par défaut (la perspective plane reste corrigée normalement). Scanner en rafale allégé : pas de rendu HD pendant la prise, traitement différé à l’édition/export, détection à 1200 px, viseur à 512 px/~5 fps, capture plus courte, résolution vidéo plafonnée. Sauvegarde de brouillon incrémentale en rafale au lieu de réécrire toutes les pages. Détection des frames caméra noires avec nouvelle tentative. Libération du cache OpenCV après chaque rendu final. Flash désactivé par défaut pour éviter les pauses vidéo iOS.
- **2.3.0** : le cadre du viseur ne se fige plus après quelques prises (moteur de suivi temps réel séparé du traitement des pages + chien de garde, relance de la vidéo si iOS la met en pause). Confirmation de prise : son, coche verte, vignette instantanée. Rafale « meilleure netteté » à l'appui, mise au point/exposition continues et toucher-pour-mettre-au-point quand le navigateur l'expose, consigne « Image floue : reculez un peu ». Compression du PDF au choix (mesuré sur 3 photos réelles : 1,1 Mo → 595 Ko en Compact → 301 Ko en Minimal, calque OCR conservé). Relecture : « Page n/total », navigation sans ré-enregistrement quand la page n'a pas changé.
- **2.2.0** : détection hybride **neuronale + géométrique** : DocCornerNet (4 coins + score, ~25 ms, WASM local) fournit un candidat et un avis sur tous les candidats OpenCV, puis le raffinement sous-pixel des bords reprend la main (sur 15 photos réelles annotées + 7 synthétiques : échecs de cadrage 3 → 1 en finale, 4 → 2 en live). Viseur live : cadre toujours droit (plus de courbes), médiane sur 8 images + zone morte (le cadre ne tremble plus à l'arrêt). Déclenchement **manuel par défaut**. **Flash à la prise de vue uniquement**. Réglages : détection neuronale, flash, déclenchement automatique. Courbure retenue seulement si nette (moins de faux bords courbes).
- **2.1.0** : accueil repensé (onglets Scan en cours / Mes documents, vignettes des PDF), glisser-déposer tactile des pages, sélection multiple par glissé, actions groupées, suppression annulable, feuille d'actions iOS, partage natif, réouverture d'un PDF pour modification avec remplacement de l'original, assemblage de plusieurs PDF, import de PDF. Détection : recherche sous-pixel de chaque bord sur le profil de gradient (luminance + canal « papier »), ajustement robuste (IRLS), passe « bords faibles » (feuille blanche sur fond clair), rejet des blocs de texte/tableaux pris pour la page, pénalité des cadrages qui coupent du texte, cohérence avec le contour suivi en direct. **Pages courbes** : bords modélisés en courbe, aplatissement automatique (homographie + interpolation de Coons) activable dans Réglages ; le live ne bloque plus sur une page courbe. Nouvelles consignes live : reflet détecté, bord coupé nommé (haut/bas/gauche/droite). API : `thumb`, `delete_many`.
- **2.0.0** : nouveau moteur de détection hybride côté navigateur. Ajout d’une segmentation document/fond par modèle photométrique des coins de l’image, d’un secours par longues lignes de Hough lorsque le contour est interrompu, d’un score structurel inspiré des lignes de texte, d’un score de confiance global et d’un contrôle qualité (netteté, exposition, cadrage, perspective, marge aux bords, suspicion de courbure). Le scanner en direct stabilise désormais le quadrilatère sur plusieurs images par médiane + lissage et ne déclenche automatiquement que lorsque la géométrie ET la qualité sont suffisamment stables. La détection finale travaille jusqu’à 1600 px et conserve l’accrochage fin sur les gradients de l’image source. Les recadrages incertains sont envoyés vers la vérification manuelle. Aucun service cloud ni nouvel envoi d’image n’est requis.
- **1.2.0** : navigation par swipe entre les pages dans l’écran de réglage ; commandes **Reprendre** et **Supprimer** directement dans la barre d’outils ; reprise photo d’une page en conservant sa position ; détection automatique renforcée (analyse multi-passes, seuil adaptatif pour les ombres, contraste local des bords, affinage fin des quatre côtés) ; accrochage A4 moins agressif pour limiter les déformations des reçus/cartes.
- **1.1.0** : scanner en rafale (caméra en direct, contour en temps réel, déclenchement automatique quand la feuille est stable, enchaînement des pages, lampe). Nouveau mode **Auto** par défaut (papier blanc pur, texte noir net, couleurs ravivées, bords nettoyés). Accentuation de la netteté. Orientation automatique (pages tournées ou à l'envers). Détection des contours plus fiable (contours couleur, départage par luminosité).
- **1.0.1** : double authentification activée depuis l'app (QR code + ajout en un geste sur le téléphone, confirmation par code), fini la clé à recopier. Ajout sur un autre appareil et désactivation depuis Réglages.
- **1.0.0** : version initiale.

