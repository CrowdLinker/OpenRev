# The SDK uses no reflection, so R8 can shrink and rename all of it.
# Navigation.kt is only for apps that have androidx.navigation.
-dontwarn androidx.navigation.**
