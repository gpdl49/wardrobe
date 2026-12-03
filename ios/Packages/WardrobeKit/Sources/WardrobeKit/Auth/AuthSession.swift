import Foundation
import Observation
import SharedOIDC

/// Local session details shown before the native API loads the user profile.
public struct AuthClaims: Codable, Hashable, Sendable {
	public var sub: String
	public var email: String?
	public var preferredUsername: String?
	public var groups: [String]
	public var expiresAt: Date

	public init(sub: String, email: String?, preferredUsername: String?, groups: [String], expiresAt: Date) {
		self.sub = sub
		self.email = email
		self.preferredUsername = preferredUsername
		self.groups = groups
		self.expiresAt = expiresAt
	}
}

protocol WardrobeOIDC: Sendable {
	func signIn(using browser: any OIDCBrowser) async throws -> OIDCCredentials
	func refresh(_ credentials: OIDCCredentials) async throws -> OIDCCredentials
	func revoke(refreshToken: String) async throws
	func endSessionURL(idToken: String?, postLogoutRedirectURI: URL) async throws -> URL
}

extension SharedOIDC.OIDCClient: WardrobeOIDC {}

/// The signed-in state and the OIDC flows (docs/ios/api-contract.md "Authentication").
@MainActor
@Observable
public final class AuthSession {
	public enum State: Hashable, Sendable {
		/// Reading the Keychain at launch.
		case restoring
		case signedOut
		case signedIn(AuthClaims)
	}

	public private(set) var state: State = .restoring
	/// Last sign-in failure, for the sign-in screen.
	public private(set) var lastError: String?
	/// Hands tokens to the API client; safe to use from any isolation.
	public nonisolated let tokens: any TokenProvider

	public let config: AppConfig
	/// True for `init(config:signedInAs:)`: no Keychain, no OIDC; `restore`
	/// and `signIn` do nothing and `signOut` only flips `state`.
	public let isStatic: Bool

	private let presenter: (any OIDCBrowser)?
	private let tokenStore: TokenStore?
	private let client: (any WardrobeOIDC)?
	private var clearingSession: Task<Void, Never>?

	public convenience init(
		config: AppConfig,
		presenter: any OIDCBrowser,
		keychain: any KeychainStorage = LiveKeychainStorage()
	) {
		let client = SharedOIDC.OIDCClient(configuration: .init(
			issuer: config.issuer, clientID: config.clientID,
			redirectURI: config.redirectURI, scopes: config.scopes
		))
		self.init(config: config, presenter: presenter, keychain: keychain, client: client)
	}

	init(config: AppConfig, presenter: any OIDCBrowser, keychain: any KeychainStorage, client: any WardrobeOIDC) {
		self.config = config
		self.presenter = presenter
		self.client = client
		self.isStatic = false
		let sessionEnd = SessionEndRelay()
		let store = TokenStore(client: client, keychain: keychain) {
			sessionEnd.session?.state = .signedOut
		}
		self.tokenStore = store
		self.tokens = store
		sessionEnd.session = self
	}

	/// Signed in without OIDC for previews, fixtures, and DEBUG local server runs.
	public init(config: AppConfig, signedInAs claims: AuthClaims, token: String = "dev") {
		self.config = config
		self.presenter = nil
		self.tokens = StaticTokenProvider(token: token)
		self.tokenStore = nil
		self.client = nil
		self.state = .signedIn(claims)
		self.isStatic = true
	}

	public func restore() async {
		guard let tokenStore, state == .restoring else { return }
		do {
			guard let stored = try await tokenStore.restoreFromKeychain() else {
				state = .signedOut
				return
			}
			var credentials = stored
			if stored.expiresAt <= .now {
				do {
					credentials = try await tokenStore.refresh()
				} catch let error as APIError where error.isSignedOut {
					state = .signedOut
					return
				} catch {
					// Retain the session on provider failures so bootstrap can retry.
				}
			}
			state = .signedIn(IDTokenProfile.claims(for: credentials))
		} catch {
			state = .signedOut
		}
	}

	public func signIn() async {
		guard let tokenStore, let client, let presenter else { return }
		await clearingSession?.value
		lastError = nil
		guard !config.clientID.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
			lastError = "Configuration error: missing OIDC client ID."
			return
		}
		do {
			let credentials = try await client.signIn(using: presenter)
			try await tokenStore.setTokens(credentials)
			state = .signedIn(IDTokenProfile.claims(for: credentials))
		} catch OIDCError.cancelled {
			return
		} catch is CancellationError {
			return
		} catch {
			lastError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
		}
	}

	public func signOut() async {
		guard let tokenStore, let client, let presenter else {
			state = .signedOut
			return
		}
		let credentials = await tokenStore.takeForSignOut()
		if let refreshToken = credentials?.refreshToken {
			try? await client.revoke(refreshToken: refreshToken)
		}
		if let url = try? await client.endSessionURL(
			idToken: credentials?.idToken, postLogoutRedirectURI: config.postLogoutRedirectURI
		), let scheme = config.postLogoutRedirectURI.scheme {
			_ = try? await presenter.authenticate(url: url, callbackScheme: scheme)
		}
		state = .signedOut
	}

	/// Called by the app when the API reports the session is over.
	public func sessionEnded() {
		state = .signedOut
		if let tokenStore {
			clearingSession = Task { try? await tokenStore.clear() }
		}
	}

	public var claims: AuthClaims? {
		if case .signedIn(let claims) = state { return claims }
		return nil
	}
}

@MainActor
private final class SessionEndRelay {
	weak var session: AuthSession?
}
