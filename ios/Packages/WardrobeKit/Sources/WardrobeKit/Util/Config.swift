import Foundation

/// Build-time configuration read from Info.plist (set from build settings in
/// ios/project.yml; see docs/ios/api-contract.md "Names").
public struct AppConfig: Sendable, Hashable {
	public var baseURL: URL
	public var apiBaseURL: URL
	public var issuer: URL
	public var clientID: String
	public var redirectURI: URL
	public var postLogoutRedirectURI: URL
	public var scopes: [String]

	public init(
		baseURL: URL, issuer: URL, clientID: String,
		apiBaseURL: URL = URL(string: "https://wardrobe-api.vidur.xyz")!,
		redirectURI: URL = URL(string: "xyz.vidur.wardrobe://oauth/callback")!,
		postLogoutRedirectURI: URL = URL(string: "xyz.vidur.wardrobe://oauth/logout")!,
		scopes: [String] = ["openid", "email", "profile", "offline_access", "urn:zitadel:iam:org:project:id:382791829931688161:aud"]
	) {
		self.baseURL = baseURL; self.issuer = issuer; self.clientID = clientID
		self.redirectURI = redirectURI; self.postLogoutRedirectURI = postLogoutRedirectURI
		self.scopes = scopes
		self.apiBaseURL = apiBaseURL
	}

	/// The URL scheme of `redirectURI`.
	public var callbackScheme: String { redirectURI.scheme ?? "xyz.vidur.wardrobe" }

	/// Reads the browser and API origins and the OIDC settings from the bundle.
	public static func fromBundle(_ bundle: Bundle = .main) -> AppConfig {
		func value(_ key: String, _ fallback: String) -> String {
			let v = bundle.object(forInfoDictionaryKey: key) as? String ?? ""
			return v.isEmpty ? fallback : v
		}
		return AppConfig(
			baseURL: URL(string: value("WardrobeBaseURL", "https://wardrobe.vidur.xyz"))!,
			issuer: URL(string: value("WardrobeOIDCIssuer", "https://z.vidur.xyz"))!,
			clientID: value("WardrobeOIDCClientID", ""),
			apiBaseURL: URL(string: value("WardrobeAPIBaseURL", "https://wardrobe-api.vidur.xyz"))!)
	}
}
