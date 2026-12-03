import Foundation
import SharedOIDC
@testable import WardrobeKit

struct TestBrowser: OIDCBrowser {
	func authenticate(url: URL, callbackScheme: String) async throws -> URL { url }
}

func credentials(
	accessToken: String = "access",
	refreshToken: String? = "refresh",
	idToken: String? = nil,
	expiresAt: Date = .now.addingTimeInterval(3600)
) -> OIDCCredentials {
	.init(accessToken: accessToken, refreshToken: refreshToken, idToken: idToken, expiresAt: expiresAt, subject: "fixture-sub")
}

actor FixtureOIDC: WardrobeOIDC {
	let signInResult: Result<OIDCCredentials, OIDCError>
	let refreshOperation: @Sendable (OIDCCredentials) async throws -> OIDCCredentials
	private(set) var refreshCount = 0
	private(set) var revoked: [String] = []
	private(set) var logoutIDToken: String?

	init(
		signIn: Result<OIDCCredentials, OIDCError> = .success(credentials()),
		refresh: @escaping @Sendable (OIDCCredentials) async throws -> OIDCCredentials = { $0 }
	) {
		self.signInResult = signIn
		self.refreshOperation = refresh
	}

	func signIn(using browser: any OIDCBrowser) async throws -> OIDCCredentials {
		try signInResult.get()
	}

	func refresh(_ credentials: OIDCCredentials) async throws -> OIDCCredentials {
		refreshCount += 1
		return try await refreshOperation(credentials)
	}

	func revoke(refreshToken: String) {
		revoked.append(refreshToken)
	}

	func endSessionURL(idToken: String?, postLogoutRedirectURI: URL) -> URL {
		logoutIDToken = idToken
		return URL(string: "https://issuer.example.test/logout")!
	}
}
