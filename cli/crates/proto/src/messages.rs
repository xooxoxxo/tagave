//! The macro behind the command and event lists.

/// Declares a list of messages once, as two enums: the names, and the bodies
/// (one variant per name, holding its data). `$key` is the body's key in
/// `schema.json`; `-> Type`, from the crate root, is what a command
/// answers with.
macro_rules! messages {
    (
        $(#[$names_meta:meta])* names $Name:ident;
        $(#[$bodies_meta:meta])* bodies $Body:ident as $key:literal;
        $( $wire:literal => $Variant:ident($Data:ty) $(-> $Reply:ident)?, )+
    ) => {
        $(#[$names_meta])*
        #[derive(serde::Serialize, serde::Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
        #[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
        pub enum $Name {
            $( #[serde(rename = $wire)] $Variant, )+
        }

        impl $Name {
            pub const ALL: &'static [Self] = &[$( Self::$Variant ),+];

            /// The name on the wire.
            pub const fn as_str(self) -> &'static str {
                match self { $( Self::$Variant => $wire, )+ }
            }

            pub fn parse(name: &str) -> Option<Self> {
                match name { $( $wire => Some(Self::$Variant), )+ _ => None }
            }
        }

        $(#[$bodies_meta])*
        #[derive(Clone, PartialEq, Debug)]
        pub enum $Body {
            $(
                #[doc = concat!("`", $wire, "`" $(, ", answers with [`", stringify!($Reply), "`](crate::", stringify!($Reply), ")")?)]
                $Variant($Data),
            )+
        }

        impl $Body {
            pub const fn name(&self) -> $Name {
                match self { $( Self::$Variant(_) => $Name::$Variant, )+ }
            }

            pub(crate) fn to_value(&self) -> serde_json::Value {
                match self { $( Self::$Variant(data) => serde_json::to_value(data), )+ }
                    .expect("protocol types always serialise")
            }

            pub(crate) fn from_value(
                name: $Name,
                value: serde_json::Value,
            ) -> Result<Self, serde_json::Error> {
                match name {
                    $( $Name::$Variant => serde_json::from_value(value).map(Self::$Variant), )+
                }
            }

            /// Name to the schemas of its data and its answer.
            #[cfg(feature = "schema")]
            pub(crate) fn schemas(types: &mut schemars::SchemaGenerator) -> serde_json::Value {
                serde_json::json!({
                    $( $wire: {
                        $key: types.subschema_for::<$Data>(),
                        $( "reply": types.subschema_for::<crate::$Reply>(), )?
                    }, )+
                })
            }
        }
    };
}
