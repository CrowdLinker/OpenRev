require "json"

package = JSON.parse(File.read(File.join(__dir__, "package.json")))

Pod::Spec.new do |s|
  s.name = package["name"]
  s.version = package["version"]
  s.summary = package["description"]
  s.homepage = package["homepage"]
  s.license = package["license"]
  s.author = "OpenRev contributors"
  s.source = { :git => "https://github.com/CrowdLinker/OpenRev.git" }
  # Only iPhone and iPad apps report installs. Elsewhere the module has nothing to say, but the app still builds.
  s.platforms = { :ios => "12.4", :tvos => "12.4", :osx => "10.15" }
  s.swift_version = "5.0"
  s.source_files = "ios/*.{m,swift}"
  s.resource_bundles = { "openrev_react_native_privacy" => ["ios/PrivacyInfo.xcprivacy"] }
  # Newer than the oldest iOS above.
  s.ios.weak_frameworks = "AdServices", "StoreKit"
  s.dependency "React-Core"
end
