#!/bin/bash
# Signs the app on GitHub's Mac, for .github/workflows/testflight.yml. The workflow "iOS app" runs the same steps with keys that
# rehearse makes up, so that a mistake shows there and not at an upload.
#
#   signing.sh prepare   puts the certificate and the profiles where Xcode finds them
#   signing.sh archive   builds, signs and exports $RUNNER_TEMP/export/OpenRev.ipa
#   signing.sh clean     removes what the two made
#   signing.sh rehearse  does the same with made-up keys and the unsigned $RUNNER_TEMP/OpenRev.xcarchive. Xcode takes only
#                        profiles that Apple signed, so codesign signs the app here instead.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${RUNNER_TEMP:?This script is for GitHub\'s Macs: it changes the keychains.}"
keys="$RUNNER_TEMP/signing"
keychain="$RUNNER_TEMP/signing.keychain-db"
openssl=/usr/bin/openssl

fail() { echo "::error::$1"; exit 1; }
read_profile() { /usr/libexec/PlistBuddy -c "Print :$2" "$keys/$1.plist"; }

prepare() {
  for name in CERTIFICATE CERTIFICATE_KEY APP_PROFILE WIDGETS_PROFILE; do
    if [ -z "${!name:-}" ]; then fail "A secret of the app-store environment is missing: $name"; fi
  done
  umask 077
  mkdir -p "$keys"
  base64 --decode <<< "$CERTIFICATE" > "$keys/certificate.cer"
  printf '%s\n' "$CERTIFICATE_KEY" > "$keys/key.pem"
  $openssl x509 -inform DER -in "$keys/certificate.cer" -out "$keys/certificate.pem" || fail "DISTRIBUTION_CERTIFICATE isn't a certificate."
  # Xcode's logs name the certificate, and with it the account.
  $openssl x509 -in "$keys/certificate.pem" -noout -subject -nameopt multiline,utf8,-esc_msb | sed -nE 's/^ *(commonName|organizationName) *= (.+)$/::add-mask::\2/p'
  if [ "$($openssl x509 -in "$keys/certificate.pem" -noout -pubkey)" != "$($openssl pkey -in "$keys/key.pem" -pubout)" ]; then
    fail "DISTRIBUTION_CERTIFICATE wasn't made with DISTRIBUTION_KEY."
  fi
  $openssl x509 -in "$keys/certificate.pem" -noout -checkend 0 > /dev/null || fail "The certificate has expired."

  # The keychain takes the two together, as a file with a password that only this run knows.
  password=$(uuidgen); echo "::add-mask::$password"
  $openssl pkcs12 -export -inkey "$keys/key.pem" -in "$keys/certificate.pem" -out "$keys/identity.p12" -passout "pass:$password"
  security create-keychain -p "$password" "$keychain"
  security set-keychain-settings -lut 3600 "$keychain"
  security unlock-keychain -p "$password" "$keychain"
  security import "$keys/identity.p12" -k "$keychain" -P "$password" -T /usr/bin/codesign > /dev/null
  security set-key-partition-list -S apple-tool:,apple: -s -k "$password" "$keychain" > /dev/null
  security list-keychains -d user -s "$keychain" login.keychain-db
  security find-identity -v -p codesigning "$keychain" | grep -q "Apple Distribution" || fail "This Mac doesn't accept the certificate as an Apple Distribution certificate."

  # Team, app id and App Group are what the profiles say, so nothing has to be typed twice.
  profiles="$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles"; mkdir -p "$profiles"
  for profile in APP WIDGETS; do
    variable="${profile}_PROFILE"
    base64 --decode <<< "${!variable}" > "$keys/$profile.mobileprovision"
    security cms -D -i "$keys/$profile.mobileprovision" > "$keys/$profile.plist" 2> /dev/null || fail "$variable isn't a profile."
    certificate=$(base64 < "$keys/certificate.cer" | tr -d '\n'); index=0; found=
    while listed=$(plutil -extract "DeveloperCertificates.$index" raw -o - "$keys/$profile.plist" 2> /dev/null); do
      if [ "$(tr -d '\n' <<< "$listed")" = "$certificate" ]; then found=yes; fi
      index=$((index + 1))
    done
    if [ -z "$found" ]; then fail "$variable was made for another certificate."; fi
    if read_profile $profile ProvisionedDevices > /dev/null 2>&1; then fail "$variable is for single devices. It must be an App Store Connect profile."; fi
    read_profile $profile Entitlements:com.apple.security.application-groups:0 > /dev/null 2>&1 || fail "$variable has no App Group. Add it to the app id and make the profile again."
    installed="$profiles/$(read_profile $profile UUID).mobileprovision"
    cp "$keys/$profile.mobileprovision" "$installed"
    echo "$installed" >> "$keys/installed.txt"
  done
  team=$(read_profile APP TeamIdentifier:0); echo "::add-mask::$team"
  app=$(read_profile APP Entitlements:application-identifier); app="${app#*.}"
  widgets=$(read_profile WIDGETS Entitlements:application-identifier); widgets="${widgets#*.}"
  group=$(read_profile APP Entitlements:com.apple.security.application-groups:0)
  if [ "$widgets" != "$app.widgets" ]; then fail "The widgets' profile must be for $app.widgets, not $widgets."; fi
  if [ "$(read_profile WIDGETS Entitlements:com.apple.security.application-groups:0)" != "$group" ]; then fail "The two profiles have different App Groups."; fi

  {
    echo "DEVELOPMENT_TEAM = $team"
    echo "APP_ID = $app"
    echo "APP_GROUP = $group"
    # Every run has a higher number than the one before, and so has every new attempt.
    echo "CURRENT_PROJECT_VERSION = $GITHUB_RUN_NUMBER.$GITHUB_RUN_ATTEMPT"
    echo "CODE_SIGN_STYLE = Manual"
    echo "CODE_SIGN_IDENTITY = Apple Distribution"
    echo "PROFILE_OpenRev = $(read_profile APP UUID)"
    echo "PROFILE_OpenRevWidgets = $(read_profile WIDGETS UUID)"
    echo 'PROVISIONING_PROFILE_SPECIFIER = $(PROFILE_$(TARGET_NAME))'
  } > Config/Local.xcconfig

  options="$RUNNER_TEMP/export.plist"
  plutil -create xml1 "$options"
  plutil -insert method -string app-store-connect "$options"
  plutil -insert destination -string export "$options"
  plutil -insert signingStyle -string manual "$options"
  plutil -insert signingCertificate -string "Apple Distribution" "$options"
  plutil -insert teamID -string "$team" "$options"
  plutil -insert manageAppVersionAndBuildNumber -bool false "$options"
  # Dots in an id would be read as a path by plutil, not by PlistBuddy.
  /usr/libexec/PlistBuddy -c "Add :provisioningProfiles dict" \
    -c "Add :provisioningProfiles:$app string $(read_profile APP UUID)" \
    -c "Add :provisioningProfiles:$widgets string $(read_profile WIDGETS UUID)" "$options"
}

run() {
  log="$RUNNER_TEMP/$1.log"; shift
  "$@" > "$log" 2>&1 || { grep "error:" "$log" | sort -u | head -40 || true; tail -20 "$log"; exit 1; }
}

archive() {
  xcodebuild -version
  run archive xcodebuild archive -project OpenRev.xcodeproj -scheme OpenRev -destination "generic/platform=iOS" -archivePath "$RUNNER_TEMP/OpenRev.xcarchive"
  run export xcodebuild -exportArchive -archivePath "$RUNNER_TEMP/OpenRev.xcarchive" -exportOptionsPlist "$RUNNER_TEMP/export.plist" -exportPath "$RUNNER_TEMP/export"
  check
  ls -l "$RUNNER_TEMP/export"/*.ipa
}

# What is uploaded: signed, and with the App Group in both parts. Without it, widgets would find no accounts.
check() {
  rm -rf "$RUNNER_TEMP/unpacked"; ditto -x -k "$RUNNER_TEMP/export/OpenRev.ipa" "$RUNNER_TEMP/unpacked"
  bundle="$RUNNER_TEMP/unpacked/Payload/OpenRev.app"
  codesign --verify --strict --deep "$bundle"
  for part in "$bundle" "$bundle/PlugIns/OpenRevWidgets.appex"; do
    codesign -d --entitlements - --xml "$part" 2> /dev/null | plutil -convert xml1 -o "$RUNNER_TEMP/unpacked/entitlements.plist" -
    /usr/libexec/PlistBuddy -c "Print :com.apple.security.application-groups:0" "$RUNNER_TEMP/unpacked/entitlements.plist"
  done
}

clean() {
  security delete-keychain "$keychain" || true
  if [ -f "$keys/installed.txt" ]; then while read -r profile; do rm -f "$profile"; done < "$keys/installed.txt"; fi
  rm -rf "$keys" "$RUNNER_TEMP/export.plist" "$RUNNER_TEMP/export" "$RUNNER_TEMP/unpacked" "$RUNNER_TEMP/OpenRev.xcarchive" Config/Local.xcconfig
}

made_up_profile() {
  cat > "$fake/profile.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>AppIDName</key><string>Rehearsal</string>
<key>ApplicationIdentifierPrefix</key><array><string>REHEARSAL1</string></array>
<key>CreationDate</key><date>$(date -u -v-1d +%Y-%m-%dT%H:%M:%SZ)</date>
<key>ExpirationDate</key><date>$(date -u -v+1d +%Y-%m-%dT%H:%M:%SZ)</date>
<key>Platform</key><array><string>iOS</string></array>
<key>IsXcodeManaged</key><false/>
<key>DeveloperCertificates</key><array><data>$(base64 < "$fake/certificate.cer")</data></array>
<key>Entitlements</key><dict>
<key>application-identifier</key><string>REHEARSAL1.$1</string>
<key>com.apple.developer.team-identifier</key><string>REHEARSAL1</string>
<key>com.apple.security.application-groups</key><array><string>group.com.crowdlinker.openrev</string></array>
<key>keychain-access-groups</key><array><string>REHEARSAL1.*</string></array>
<key>beta-reports-active</key><true/>
<key>get-task-allow</key><false/>
</dict>
<key>Name</key><string>Rehearsal $1</string>
<key>TeamIdentifier</key><array><string>REHEARSAL1</string></array>
<key>TeamName</key><string>Rehearsal</string>
<key>TimeToLive</key><integer>2</integer>
<key>UUID</key><string>$(uuidgen)</string>
<key>Version</key><integer>1</integer>
</dict></plist>
PLIST
  $openssl smime -sign -binary -nodetach -outform der -in "$fake/profile.plist" -signer "$fake/certificate.pem" -inkey "$fake/key.pem" | base64
}

rehearse() {
  if [ "${GITHUB_ACTIONS:-}" != true ]; then fail "The rehearsal makes this Mac trust a made-up certificate."; fi
  fake="$RUNNER_TEMP/made-up"; mkdir -p "$fake"
  cat > "$fake/request.cnf" <<'CONFIG'
[req]
prompt = no
distinguished_name = name
x509_extensions = extensions
[name]
UID = REHEARSAL1
CN = Apple Distribution: Rehearsal (REHEARSAL1)
OU = REHEARSAL1
O = Rehearsal
[extensions]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
CONFIG
  $openssl req -x509 -new -newkey rsa:2048 -nodes -sha256 -days 2 -config "$fake/request.cnf" -keyout "$fake/key.pem" -out "$fake/certificate.pem" 2> /dev/null
  $openssl x509 -in "$fake/certificate.pem" -outform DER -out "$fake/certificate.cer"
  sudo security add-trusted-cert -d -r trustRoot -p codeSign -k /Library/Keychains/System.keychain "$fake/certificate.pem"
  CERTIFICATE=$(base64 < "$fake/certificate.cer")
  CERTIFICATE_KEY=$(cat "$fake/key.pem")
  APP_PROFILE=$(made_up_profile com.crowdlinker.openrev)
  WIDGETS_PROFILE=$(made_up_profile com.crowdlinker.openrev.widgets)
  prepare
  for target in OpenRev OpenRevWidgets; do
    settings=$(xcodebuild -project OpenRev.xcodeproj -target $target -configuration Release -sdk iphoneos -showBuildSettings 2> /dev/null)
    if [ $target = OpenRev ]; then profile=APP; else profile=WIDGETS; fi
    for line in "PROVISIONING_PROFILE_SPECIFIER = $(read_profile $profile UUID)" "CODE_SIGN_IDENTITY = Apple Distribution" "CODE_SIGN_STYLE = Manual" \
      "DEVELOPMENT_TEAM = REHEARSAL1" "CURRENT_PROJECT_VERSION = $GITHUB_RUN_NUMBER.$GITHUB_RUN_ATTEMPT"; do
      grep -qxF "    $line" <<< "$settings" || fail "$target isn't built with $line"
    done
  done
  plutil -lint "$RUNNER_TEMP/export.plist"
  mkdir -p "$RUNNER_TEMP/export/Payload"
  ditto "$RUNNER_TEMP/OpenRev.xcarchive/Products/Applications/OpenRev.app" "$RUNNER_TEMP/export/Payload/OpenRev.app"
  sed 's/\$(APP_GROUP)/group.com.crowdlinker.openrev/' Config/App.entitlements > "$fake/entitlements.plist"
  for part in Payload/OpenRev.app/PlugIns/OpenRevWidgets.appex Payload/OpenRev.app; do
    codesign --force --sign "Apple Distribution" --keychain "$keychain" --timestamp=none --entitlements "$fake/entitlements.plist" "$RUNNER_TEMP/export/$part"
  done
  ditto -c -k --keepParent "$RUNNER_TEMP/export/Payload" "$RUNNER_TEMP/export/OpenRev.ipa"
  check
  clean
  if [ -e Config/Local.xcconfig ] || [ -e "$keys" ] || [ -e "$keychain" ]; then fail "Something of the keys is left."; fi
}

case "${1:-}" in
  prepare | archive | clean | rehearse) "$1" ;;
  *) echo "Usage: signing.sh prepare|archive|clean|rehearse"; exit 2 ;;
esac
