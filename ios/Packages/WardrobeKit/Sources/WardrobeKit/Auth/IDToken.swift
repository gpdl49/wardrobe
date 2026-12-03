import Foundation
import SharedOIDC

/// Local display details from an ID token already checked by SharedOIDC.
/// Wardrobe permissions and groups come from the native API's /me response.
struct IDTokenProfile: Decodable {
	let sub: String
	let email: String?
	let username: String?

	private enum CodingKeys: String, CodingKey {
		case sub, email
		case username = "preferred_username"
	}

	static func claims(for credentials: OIDCCredentials) -> AuthClaims {
		let profile = credentials.idToken.flatMap(Self.decode)
		let matchingProfile = profile?.sub == credentials.subject ? profile : nil
		return AuthClaims(
			sub: credentials.subject,
			email: matchingProfile?.email,
			preferredUsername: matchingProfile?.username,
			groups: [],
			expiresAt: credentials.expiresAt
		)
	}

	private static func decode(_ token: String) -> Self? {
		let parts = token.split(separator: ".")
		guard parts.count == 3 else { return nil }
		var base64 = parts[1].replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
		base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
		guard let payload = Data(base64Encoded: base64) else { return nil }
		return try? JSONDecoder().decode(Self.self, from: payload)
	}
}
